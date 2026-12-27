package errorreport

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
)

// MarkTerminal disables future durable error reporting after any control-plane
// callback proves this VM agent resource is no longer accepted. Queued rows are
// removed because retrying them cannot succeed with this callback identity.
func (r *Reporter) MarkTerminal(reason string) {
	if r == nil {
		return
	}
	r.stateMu.Lock()
	defer r.stateMu.Unlock()
	r.markTerminalLocked(reason)
}

func (r *Reporter) markTerminalLocked(reason string) {
	if !r.terminal.CompareAndSwap(false, true) {
		return
	}
	slog.Warn("errorreport: terminal callback state latched; dropping queued reports", "reason", reason)
	if r.db == nil {
		return
	}
	if _, err := r.db.Exec(`DELETE FROM error_report_outbox`); err != nil {
		slog.Warn("errorreport: failed to clear terminal outbox", "error", boundedError(err, r.config.StoredErrorBytes))
		return
	}
	if err := r.cleanupSpool(); err != nil {
		slog.Warn("errorreport: failed to clean terminal spool", "error", boundedError(err, r.config.StoredErrorBytes))
	}
}

func (r *Reporter) terminalStopped() bool {
	return r != nil && r.terminal.Load()
}

func (r *Reporter) pendingCount() int {
	if r == nil || r.db == nil {
		return 0
	}
	var count int
	_ = r.db.QueryRow(`SELECT COUNT(*) FROM error_report_outbox`).Scan(&count)
	return count
}

var validIncidentID = regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{26}$`)

func (r *Reporter) PauseNodeCallbacks() {
	if r != nil {
		r.nodePaused.Store(true)
	}
}

func (r *Reporter) ResumeWithNodeCredential(token string) {
	if r == nil {
		return
	}
	r.stateMu.Lock()
	r.authToken = token
	r.authRevision++
	r.terminal.Store(false)
	r.nodePaused.Store(false)
	r.stateMu.Unlock()
	r.Start()
	r.signalFlush()
}

// An old in-flight report cannot re-latch a repaired node, including an
// identical token redelivery. Failure writes and repair serialize locally.
func (r *Reporter) handleReportFailure(batch []outboxRow, status int, response string, revision uint64, requestErr error) error {
	r.stateMu.Lock()
	defer r.stateMu.Unlock()
	if r.authRevision != revision || r.nodePaused.Load() {
		return fmt.Errorf("node callback delivery paused or replaced")
	}
	deliveryErr := fmt.Errorf("status=%d transport=%v", status, requestErr)
	var unknown *nonSAMNodeResponse
	if errors.As(requestErr, &unknown) {
		// Retain unknown-authority refusals until delivery, retention or bounded queue eviction.
		_ = r.recordAttempt(batch, deliveryErr, false, true)
		return deliveryErr
	}
	permanent := permanentCallbackFailureStatus(status) || status == http.StatusRequestEntityTooLarge
	_ = r.markAttempt(batch, deliveryErr, permanent)
	if terminalCallbackFailureStatus(status) {
		r.markTerminalLocked(terminalCallbackFailureReason)
	}
	return deliveryErr
}
