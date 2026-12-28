package acp

import (
	"log/slog"
	"time"

	"github.com/google/uuid"
)

type sessionErrorUpdater interface {
	MarkError(workspaceID, sessionID, agentType, message string) error
}

// RetryFailedStart says that the caller tries again when the agent does not start, and tells SAM itself
// when it gives up. SAM ends a chat whose agent reports an error, so a failure only counts as recovering.
func (h *SessionHost) RetryFailedStart(retry bool) { h.retryFailedStart.Store(retry) }

func (h *SessionHost) publishSelectionFailure(agentType, message string) {
	if h.retryFailedStart.Load() {
		h.broadcastAgentStatus(StatusRecovering, agentType, "")
		h.reportActivity("recovering")
		return
	}
	h.broadcastAgentStatus(StatusError, agentType, message)
	h.persistAgentSelectionFailure(agentType, message)
	h.reportActivity("error")
}

func (h *SessionHost) persistAgentSelectionFailure(agentType, message string) {
	message = redactAgentDiagnosticText(message)
	if updater, ok := h.config.SessionManager.(sessionErrorUpdater); ok && h.config.SessionID != "" {
		if err := updater.MarkError(h.config.WorkspaceID, h.config.SessionID, agentType, message); err != nil {
			slog.Warn("Failed to persist agent selection error", "error", err)
		}
	}
	if h.config.MessageReporter != nil && h.config.SessionID != "" {
		content := "Agent startup failed: " + message
		if message == "model_provider_credential_missing" {
			content = "Agent startup failed because its provider connection is missing."
		}
		if err := h.config.MessageReporter.Enqueue(MessageReportEntry{
			MessageID: uuid.NewString(), SessionID: h.config.SessionID, Role: "system",
			Content: content, Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
		}); err != nil {
			slog.Warn("Failed to persist agent selection system message", "error", err)
		}
	}
}
