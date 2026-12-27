package acp

import "log/slog"

// IdleCredentialRestartOutcome says what RestartIdleAgentProcessForCredentialRenewal did.
type IdleCredentialRestartOutcome int

const (
	// IdleCredentialRestartNoProcess: no agent process is running (or the host is
	// stopped). The next agent start already reads the current MCP servers.
	IdleCredentialRestartNoProcess IdleCredentialRestartOutcome = iota
	// IdleCredentialRestartBusy: a turn, a restart, crash recovery or secret work is in
	// progress. Nothing was touched; ask again later.
	IdleCredentialRestartBusy
	// IdleCredentialRestartRestarted: the idle agent process was stopped and the
	// process monitor restarts it in place, LoadSession-resuming the conversation.
	IdleCredentialRestartRestarted
)

// RestartIdleAgentProcessForCredentialRenewal replaces the running agent process so
// it picks up a renewed SAM MCP token, but only while the host is idle: never in the
// middle of a turn. The caller installs the renewed MCP servers (SetMcpServers) first.
//
// Idleness is decided under the same locks that admit a prompt (h.mu, then h.promptMu,
// the order the guarded cancel uses), and a fence (credentialRestartPending) keeps
// prompt admission closed until the stop returns, so a prompt cannot be admitted onto
// the process being stopped. A prompt that arrives meanwhile is refused exactly as one
// that arrives during a cancel's restart. As with
// RestartAgentProcessForCredentialRotation, the host stays registered and is never
// marked stopped, and the exit is flagged intentional so it is not counted as a crash.
func (h *SessionHost) RestartIdleAgentProcessForCredentialRenewal() IdleCredentialRestartOutcome {
	h.mu.Lock()
	process := h.process
	if process == nil || h.status == HostStopped {
		h.mu.Unlock()
		return IdleCredentialRestartNoProcess
	}
	// Checked before promptMu is taken: secret work has its own mutex, which other
	// paths take under h.mu only.
	if h.status != HostReady || h.crashRecoveryInProgress || h.hasSecretExecutionWork() {
		h.mu.Unlock()
		return IdleCredentialRestartBusy
	}
	h.promptMu.Lock()
	if h.promptInFlight || h.evictionPending || h.evictionReplayPending > 0 ||
		h.guardedCancelPending || h.credentialRestartPending {
		h.promptMu.Unlock()
		h.mu.Unlock()
		return IdleCredentialRestartBusy
	}
	h.credentialRestartPending = true
	h.intentionalProcessStop = process
	h.promptMu.Unlock()
	h.mu.Unlock()

	// Stop outside the locks: it can block for the process's own shutdown timeout.
	if err := process.Stop(); err != nil {
		slog.Warn("Idle agent restart for a renewed SAM MCP token: failed to stop agent process",
			"workspaceId", h.config.WorkspaceID, "sessionId", h.config.SessionID, "error", err)
	} else {
		slog.Info("Restarting idle agent process for a renewed SAM MCP token",
			"workspaceId", h.config.WorkspaceID, "sessionId", h.config.SessionID)
	}
	h.promptMu.Lock()
	h.credentialRestartPending = false
	h.promptMu.Unlock()
	return IdleCredentialRestartRestarted
}
