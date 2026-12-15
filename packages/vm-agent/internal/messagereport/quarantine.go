package messagereport

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"
)

// QuarantinedMessage is an original outbox row with its recovery metadata.
// Export never changes the row or its original sequence/message identity.
type QuarantinedMessage struct {
	Message
	Sequence           int64  `json:"sequence"`
	QuarantinedAt      string `json:"quarantinedAt"`
	Reason             string `json:"reason"`
	SuccessorSessionID string `json:"successorSessionId"`
}

type QuarantinePage struct {
	Messages  []QuarantinedMessage `json:"messages"`
	NextAfter int64                `json:"nextAfter"`
	HasMore   bool                 `json:"hasMore"`
}

// ExportQuarantine pages by original outbox sequence. The configured transport
// batch size bounds each page; callers follow nextAfter while hasMore is true.
func (r *Reporter) ExportQuarantine(after int64) (QuarantinePage, error) {
	page := QuarantinePage{Messages: []QuarantinedMessage{}}
	if r == nil {
		return page, fmt.Errorf("messagereport: reporter unavailable")
	}
	r.mu.Lock()
	includePending := r.quarantineBlockedSession != ""
	r.mu.Unlock()
	return ExportQuarantineDatabase(r.db, r.cfg, after, includePending)
}

// ExportQuarantineDatabase also works when reporter startup refused a handoff.
func ExportQuarantineDatabase(db *sql.DB, cfg Config, after int64, includePending bool) (QuarantinePage, error) {
	page := QuarantinePage{Messages: []QuarantinedMessage{}}
	defaults := DefaultConfig()
	if cfg.BatchMaxSize <= 0 {
		cfg.BatchMaxSize = defaults.BatchMaxSize
	}
	if cfg.BatchMaxBytes <= 0 {
		cfg.BatchMaxBytes = defaults.BatchMaxBytes
	}
	rows, err := db.Query(`SELECT id, message_id, session_id, role, content,
  COALESCE(tool_metadata, ''), created_at, COALESCE(origin, ''), COALESCE(quarantined_at, ''),
  COALESCE(quarantine_reason, 'preservation_pending'), COALESCE(successor_session_id, '')
  FROM message_outbox WHERE (quarantined_at IS NOT NULL OR ?) AND id > ? ORDER BY id LIMIT ?`, includePending, after, cfg.BatchMaxSize+1)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	pageBytes := 0
	for rows.Next() {
		var msg QuarantinedMessage
		if err := rows.Scan(&msg.Sequence, &msg.MessageID, &msg.SessionID, &msg.Role, &msg.Content,
			&msg.ToolMetadata, &msg.Timestamp, &msg.Origin, &msg.QuarantinedAt, &msg.Reason, &msg.SuccessorSessionID); err != nil {
			return page, err
		}
		encoded, err := json.Marshal(msg)
		if err != nil {
			return page, err
		}
		if len(page.Messages) == cfg.BatchMaxSize || (len(page.Messages) > 0 && pageBytes+len(encoded) > cfg.BatchMaxBytes) {
			page.HasMore = true
			break
		}
		pageBytes += len(encoded)
		page.Messages = append(page.Messages, msg)
		page.NextAfter = msg.Sequence
	}
	return page, rows.Err()
}

// LogRetainedMessages makes the retention boundary explicit before an owner
// shuts down a reporter. SQLite survives workspace recycling and agent restart,
// but cannot survive destruction of its node disk; export before that boundary.
func (r *Reporter) LogRetainedMessages(reason string) {
	if r == nil {
		return
	}
	r.mu.Lock()
	workspaceID, currentSessionID := r.workspaceID, r.sessionID
	r.mu.Unlock()
	rows, err := r.db.Query(`SELECT session_id, COALESCE(successor_session_id,?), COUNT(*) FROM message_outbox GROUP BY session_id, successor_session_id`, currentSessionID)
	if err != nil {
		slog.Error("messagereport: cannot inspect retained quarantine", "workspaceId", workspaceID, "error", err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var oldID, newID string
		var count int
		if err := rows.Scan(&oldID, &newID, &count); err != nil {
			slog.Error("messagereport: read retained quarantine", "error", err)
			return
		}
		slog.Error("messagereport: undelivered originals retained on node disk; node destruction will lose these rows unless exported", "workspaceId", workspaceID, "oldSessionId", oldID, "newSessionId", newID, "rowCount", count, "reason", reason)
	}
}

var errQuarantineCapacity = errors.New("messagereport: quarantine capacity exhausted; originals held for export")

// quarantineUndeliverableSession retains every original row of a refused
// session outside the delivery queue. A reused workspace can keep delivering
// its current session while the owner exports the refused originals.
func (r *Reporter) quarantineUndeliverableSession(batch []outboxRow, wsID, reason string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	sessionID := batch[0].sessionID
	tx, err := r.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var retained, pending int
	if err = tx.QueryRow("SELECT COUNT(*) FROM message_outbox WHERE quarantined_at IS NOT NULL").Scan(&retained); err != nil {
		return err
	}
	if err = tx.QueryRow("SELECT COUNT(*) FROM message_outbox WHERE quarantined_at IS NULL AND session_id = ?", sessionID).Scan(&pending); err != nil {
		return err
	}
	if retained+pending > r.cfg.QuarantineMaxSize {
		if r.quarantineBlockedSession != sessionID {
			slog.Error("messagereport: cannot quarantine rejected session; originals held for export without further HTTP retries", "workspaceId", wsID, "oldSessionId", sessionID, "newSessionId", r.sessionID, "rowCount", pending)
		}
		r.quarantineBlockedSession, r.quarantineBlockedReason = sessionID, reason
		return errQuarantineCapacity
	}
	_, err = tx.Exec(`UPDATE message_outbox SET quarantined_at = ?, quarantine_reason = ?, successor_session_id = ? WHERE session_id = ? AND quarantined_at IS NULL`, time.Now().UTC().Format(time.RFC3339Nano), reason, r.sessionID, sessionID)
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	slog.Warn("messagereport: rejected session quarantined; export through message-quarantine", "workspaceId", wsID, "oldSessionId", sessionID, "newSessionId", r.sessionID, "rowCount", pending, "reason", reason)
	return nil
}
