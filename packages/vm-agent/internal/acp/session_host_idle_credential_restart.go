package acp

import (
	"log/slog"
	"sync"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// IdleCredentialRestartOutcome says what RestartIdleAgentProcessForCredentialRenewal did.
type IdleCredentialRestartOutcome int

const (
	// IdleCredentialRestartNoProcess: no agent process is running (or the host is
	// stopped). The next agent start already reads the current MCP servers.
	IdleCredentialRestartNoProcess IdleCredentialRestartOutcome = iota
	// IdleCredentialRestartBusy: a turn, background work the harness still owns, a
	// restart, crash recovery or secret work is in progress. Nothing was touched; ask
	// again later.
	IdleCredentialRestartBusy
	// IdleCredentialRestartUnsupported: this session is never restarted for a renewal,
	// because the restart would lose something. Either the agent cannot resume its
	// conversation (no LoadSession, or no session yet), or its credential is a file the
	// restart would rewrite with the value from the first start. The renewed MCP servers
	// stay installed for the next start.
	IdleCredentialRestartUnsupported
	// IdleCredentialRestartRestarted: the idle agent process was stopped and the
	// process monitor restarts it in place, LoadSession-resuming the conversation.
	IdleCredentialRestartRestarted
)

// RestartIdleAgentProcessForCredentialRenewal replaces the running agent process so
// it picks up a renewed SAM MCP token, but only while the host is idle: never in the
// middle of a turn, and never while background work the harness owns is running or
// settled less than settlingWindow ago (an autonomous completion turn may still
// follow). The caller installs the renewed MCP servers (SetMcpServers) first.
//
// Idleness is decided under the same locks that admit a prompt (h.mu, then h.promptMu,
// the order the guarded cancel uses). A fence (credentialRestartProcess) then keeps
// prompt admission closed until the process monitor has handled this process's exit
// (handleProcessExit), so a prompt cannot be admitted onto the stopped process between
// Stop returning and the monitor detaching it. As with
// RestartAgentProcessForCredentialRotation, the host stays registered and is never
// marked stopped, and the exit is flagged intentional so it is not counted as a crash.
// If LoadSession fails on the restart, the host falls back to a new session exactly as
// it does after a guarded cancel's restart.
func (h *SessionHost) RestartIdleAgentProcessForCredentialRenewal(settlingWindow time.Duration) IdleCredentialRestartOutcome {
	h.mu.Lock()
	process := h.process
	if process == nil || h.status == HostStopped {
		h.mu.Unlock()
		return IdleCredentialRestartNoProcess
	}
	if !h.agentSupportsLoadSession || h.sessionID == "" || h.credInjectionMode == "auth-file" {
		h.mu.Unlock()
		return IdleCredentialRestartUnsupported
	}
	// Checked before promptMu is taken: harness and secret work have their own mutexes,
	// which other paths take under h.mu only.
	if h.status != HostReady || h.crashRecoveryInProgress || h.harnessWorkBlocksRestart(settlingWindow) ||
		h.agentActivity.blocksRestart(h.now(), settlingWindow) {
		h.mu.Unlock()
		return IdleCredentialRestartBusy
	}
	h.promptMu.Lock()
	if h.promptInFlight || h.evictionPending || h.evictionReplayPending > 0 ||
		h.guardedCancelPending || h.credentialRestartProcess != nil {
		h.promptMu.Unlock()
		h.mu.Unlock()
		return IdleCredentialRestartBusy
	}
	h.credentialRestartProcess = process
	h.intentionalProcessStop = process
	h.promptMu.Unlock()
	h.mu.Unlock()

	// Stop outside the locks: it can block for the process's own shutdown timeout.
	if err := process.Stop(); err != nil {
		// Stop reports container cleanup failures even when the process exited, and the
		// exit monitor restarts the agent once it handles that exit. As for a guarded
		// cancel, admission stays closed until then (handleProcessExit releases the fence),
		// and the restart counts as done so it is not repeated onto the replacement.
		slog.Warn("Idle agent restart for a renewed SAM MCP token: agent process stop reported an error",
			"workspaceId", h.config.WorkspaceID, "sessionId", h.config.SessionID, "error", err)
	}
	slog.Info("Restarting idle agent process for a renewed SAM MCP token",
		"workspaceId", h.config.WorkspaceID, "sessionId", h.config.SessionID)
	return IdleCredentialRestartRestarted
}

// harnessWorkBlocksRestart reports whether harness-owned work (Claude background tasks,
// open tool calls, secret commands) is live, or settled less than settlingWindow ago.
// Settling can last indefinitely in memory, so past the window the session counts as
// idle again.
func (h *SessionHost) harnessWorkBlocksRestart(settlingWindow time.Duration) bool {
	work := h.harnessWorkSnapshot()
	switch work.State {
	case harnessWorkActive:
		return true
	case harnessWorkSettling:
		return work.ProgressAt.IsZero() || h.now().Before(work.ProgressAt.Add(settlingWindow))
	default:
		return false
	}
}

// releaseCredentialRestartFence reopens prompt admission closed by an idle credential
// restart of process. handleProcessExit calls it once it has handled that process's
// exit, whatever it decided; a fence owned by another process is left alone.
func (h *SessionHost) releaseCredentialRestartFence(process agentProcess) {
	h.promptMu.Lock()
	defer h.promptMu.Unlock()
	if process != nil && h.credentialRestartProcess == process {
		h.credentialRestartProcess = nil
	}
}

// agentActivityTracker records when the agent last produced a session update and which
// of its tool calls are open, whatever the harness. An agent can work without a prompt
// in flight (a turn it starts itself after background work completes), and one long
// command can be silent for minutes, so an idle restart waits for both. Tool calls an
// agent never closes are dropped at the end of each prompt turn, where ACP marks the
// turn boundary; until then the session simply counts as busy, which is safe.
//
// note does not read the clock: it runs on every session/update, where clock reads
// belong to usage capture. Restart checks run only while a renewed token waits to be
// picked up, and the first one stamps unseen activity with its own reading. The
// window therefore never starts before the activity, but can start as late as that
// check: a renewal can wait a full window even when the agent was already quiet.
type agentActivityTracker struct {
	mu        sync.Mutex
	unstamped bool
	lastAt    time.Time
	openCalls map[string]struct{}
}

func (a *agentActivityTracker) note(params acpsdk.SessionNotification) {
	update := params.Update
	id, status := "", (*acpsdk.ToolCallStatus)(nil)
	switch {
	case update.ToolCall != nil:
		id, status = string(update.ToolCall.ToolCallId), &update.ToolCall.Status
	case update.ToolCallUpdate != nil:
		id, status = string(update.ToolCallUpdate.ToolCallId), update.ToolCallUpdate.Status.Ptr()
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.unstamped = true
	if id == "" {
		return
	}
	if status != nil && isTerminalACPToolCallStatus(*status) {
		delete(a.openCalls, id)
		return
	}
	if a.openCalls == nil {
		a.openCalls = make(map[string]struct{})
	}
	a.openCalls[id] = struct{}{}
}

func (a *agentActivityTracker) endTurn() {
	a.mu.Lock()
	a.openCalls = nil
	a.mu.Unlock()
}

func (a *agentActivityTracker) blocksRestart(now time.Time, window time.Duration) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.unstamped {
		a.lastAt, a.unstamped = now, false
	}
	return len(a.openCalls) > 0 || (!a.lastAt.IsZero() && now.Before(a.lastAt.Add(window)))
}
