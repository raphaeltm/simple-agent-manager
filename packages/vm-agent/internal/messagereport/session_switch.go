package messagereport

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"
)

// SetSessionID drains while the old callback binding is still valid, then keeps
// undelivered originals in quarantine before changing the enqueue identity.
// The control plane must call this BEFORE changing workspace.chat_session_id.
// Enqueue and flush cannot cross the drain/quarantine boundary.
func (r *Reporter) SetSessionID(id string) error {
	if r == nil {
		return nil
	}
	if strings.TrimSpace(id) == "" {
		return fmt.Errorf("messagereport: empty session ID")
	}
	finish := r.beginSessionSwitch()
	defer finish()
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.switchSessionLocked(id)
}

// SwitchSession requires the identity the caller observed. Replays of the same
// handoff are safe; a concurrent handoff to a different successor is refused.
func (r *Reporter) SwitchSession(oldID, newID string) error {
	if r == nil {
		return fmt.Errorf("messagereport: reporter unavailable")
	}
	if oldID == "" || newID == "" {
		return fmt.Errorf("messagereport: session identities required")
	}
	finish := r.beginSessionSwitch()
	defer finish()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.sessionID != oldID && r.sessionID != newID {
		return fmt.Errorf("messagereport: session switch conflict")
	}
	return r.switchSessionLocked(newID)
}

// beginSessionSwitch cancels any in-flight normal request/backoff before waiting
// for delivery serialization. switchMu keeps multiple handoffs from clearing
// each other's switching flag. Caller acquires mu only after this returns.
func (r *Reporter) beginSessionSwitch() func() {
	r.switchMu.Lock()
	r.mu.Lock()
	r.switching = true
	if r.flushCancel != nil {
		r.flushCancel()
	}
	r.mu.Unlock()
	r.flushMu.Lock()
	return func() {
		r.mu.Lock()
		r.switching = false
		r.mu.Unlock()
		r.flushMu.Unlock()
		r.switchMu.Unlock()
	}
}

func (r *Reporter) switchSessionLocked(id string) error {
	oldID := r.sessionID
	if r.terminalPersistenceFailure {
		return fmt.Errorf("messagereport: session switch refused: %s", r.terminalPersistenceReason)
	}
	if oldID == id {
		return nil
	}
	// This is a single deadline for the whole outbox, not one timeout per row.
	// No retry backoff: failed delivery is retained durably instead of delaying
	// scheduling for the normal reporter's five-minute retry budget.
	ctx, cancel := context.WithTimeout(context.Background(), r.cfg.SessionDrainTimeout)
	defer cancel()
	var terminalDrainError error
	for r.quarantineBlockedSession != oldID && r.authToken != "" && r.credentialWait.rejectedToken != r.authToken && !r.terminalPersistenceFailure && !r.nodeCallbacksPaused.Load() && !r.messageLimitReached {
		batch, err := r.readBatch()
		if err != nil {
			return err
		}
		if len(batch) == 0 {
			break
		}
		body, err := buildBatchBody(batch)
		if err != nil {
			return err
		}
		url := strings.TrimRight(r.cfg.Endpoint, "/") + "/api/workspaces/" + r.workspaceID + "/messages"
		answer, err := r.doPostWithContext(ctx, url, r.authToken, body)
		status := answer.status
		// Only SAM's own refusal pauses the credential or ends persistence; any
		// other answer leaves the rows to the quarantine below, kept for export.
		if answer.samRefusal && status == 401 {
			r.credentialWait = credentialWait{rejectedToken: r.authToken, since: r.now()}
			slog.Warn("messagereport: handoff delivery paused on rejected credential", "workspaceId", r.workspaceID, "oldSessionId", oldID, "newSessionId", id)
		}
		if answer.samRefusal && isTerminalBatchResponse(status) {
			r.terminalPersistenceFailure = true
			r.terminalPersistenceReason = fmt.Sprintf("message handoff returned terminal status %d", status)
			terminalDrainError = fmt.Errorf("messagereport: %s", r.terminalPersistenceReason)
		}
		// 204 acknowledges a closed session, not persistence of these messages.
		if err != nil || status < 200 || status >= 300 || status == 204 {
			break
		}
		r.deleteBatch(batch)
		if ctx.Err() != nil {
			break
		}
	}
	if err := r.quarantineOtherSessions(id); err != nil {
		return err
	}
	if terminalDrainError != nil {
		return terminalDrainError
	}
	r.messageLimitReached = false
	r.sessionID = id
	r.quarantineBlockedSession, r.quarantineBlockedReason = "", ""
	slog.Info("messagereport: session switched", "workspaceId", r.workspaceID, "oldSessionId", oldID, "newSessionId", id)
	return nil
}

// quarantineOtherSessions preserves rows in place, including sequence, content,
// origin and attempt history. Its capacity check and update are one transaction.
// Called before the loop starts at restart, or with mu and flushMu held.
func (r *Reporter) quarantineOtherSessions(newID string) error {
	tx, err := r.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var retained, pending int
	if err = tx.QueryRow("SELECT COUNT(*) FROM message_outbox WHERE quarantined_at IS NULL AND session_id != ?", newID).Scan(&pending); err != nil {
		return err
	}
	if pending == 0 {
		return nil
	}
	if err = tx.QueryRow("SELECT COUNT(*) FROM message_outbox WHERE quarantined_at IS NOT NULL").Scan(&retained); err != nil {
		return err
	}
	if retained+pending > r.cfg.QuarantineMaxSize {
		slog.Error("messagereport: session switch refused; quarantine capacity exhausted, original rows retained",
			"workspaceId", r.workspaceID, "oldSessionId", r.sessionID, "newSessionId", newID, "rowCount", pending, "retained", retained, "maxSize", r.cfg.QuarantineMaxSize)
		return fmt.Errorf("messagereport: quarantine capacity exhausted (%d/%d); session switch refused", retained+pending, r.cfg.QuarantineMaxSize)
	}
	_, err = tx.Exec(`UPDATE message_outbox SET quarantined_at = ?, quarantine_reason = 'session_switch', successor_session_id = ? WHERE quarantined_at IS NULL AND session_id != ?`, time.Now().UTC().Format(time.RFC3339Nano), newID, newID)
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	if pending > 0 {
		slog.Warn("messagereport: undelivered session messages quarantined; export through message-quarantine",
			"workspaceId", r.workspaceID, "oldSessionId", r.sessionID, "newSessionId", newID, "rowCount", pending)
	}
	return nil
}

// enqueueQuarantined handles late output from a producer bound to the old chat.
// mu serializes this capacity check with enqueue and handoffs.
func (r *Reporter) enqueueQuarantined(msg Message, successor string) error {
	var count int
	if err := r.db.QueryRow("SELECT COUNT(*) FROM message_outbox WHERE quarantined_at IS NOT NULL").Scan(&count); err != nil {
		return err
	}
	if count >= r.cfg.QuarantineMaxSize {
		slog.Error("messagereport: late message refused; quarantine full", "workspaceId", r.workspaceID,
			"oldSessionId", msg.SessionID, "newSessionId", successor, "rowCount", 1, "messageId", msg.MessageID, "action", "rejected")
		return fmt.Errorf("messagereport: quarantine full")
	}
	_, err := r.db.Exec(`INSERT OR IGNORE INTO message_outbox
  (message_id, session_id, role, content, tool_metadata, created_at, origin, quarantined_at, quarantine_reason, successor_session_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'late_session_output', ?)`,
		msg.MessageID, msg.SessionID, msg.Role, msg.Content, msg.ToolMetadata, msg.Timestamp, msg.Origin, time.Now().UTC().Format(time.RFC3339Nano), successor)
	return err
}
