package acp

import "context"

// RestoreAgentAttempt tags only a newly selected process. An idempotent retry
// never takes ownership of an already ready host, so cleanup cannot kill it.
func (h *SessionHost) RestoreAgentAttempt(ctx context.Context, agentType, expectedACP, attemptID string) error {
	return h.selectAgent(ctx, agentType, true, expectedACP, attemptID)
}

// OwnsResumeAttempt is checked under the server's workspace lifecycle lock
// before an acknowledged resume that lost D1 authority is compensated.
func (h *SessionHost) OwnsResumeAttempt(attemptID string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return attemptID != "" && h.resumeAttemptID == attemptID
}

// StopResumeAttempt makes ownership comparison and irreversible retirement one
// atomic decision with agent selection. Cancellation fences process attachment
// before Stop performs its potentially blocking reporting and viewer cleanup.
func (h *SessionHost) StopResumeAttempt(attemptID string) bool {
	h.mu.Lock()
	if attemptID == "" || h.resumeAttemptID != attemptID || h.lifecycleContext().Err() != nil {
		h.mu.Unlock()
		return false
	}
	h.cancel()
	h.mu.Unlock()
	h.Stop()
	return true
}
