package acp

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/diagredact"
)

const crashRecoveredStopReason = "recovered"

// fatalErrorStopReason marks prompt terminations where the agent process/session
// cannot continue (rapid exit, max restarts, unrecoverable crash, prompt timeout).
// The control plane maps this to terminal task failure; plain "error" stopReasons
// are recoverable and map to awaiting_followup in conversation mode.
const FatalErrorStopReason = "fatal_error"

const fatalErrorStopReason = FatalErrorStopReason

func isCrashPromptError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, syscall.EPIPE) || errors.Is(err, syscall.ECONNRESET) {
		return true
	}
	msg := strings.ToLower(err.Error())
	crashPatterns := []string{
		"broken pipe",
		"connection reset",
		"connection closed",
		"peer disconnected",
		"stdin is closed",
		"unexpected eof",
	}
	for _, pattern := range crashPatterns {
		if strings.Contains(msg, pattern) {
			return true
		}
	}
	return false
}

func redactAgentDiagnosticText(text string) string {
	return diagredact.Text(text)
}

type recoveryNotify func(stopReason string, err error)

// crashRecoveryPrerequisites snapshots the fields required to begin LoadSession
// recovery. It is captured at prompt start so recovery can still proceed if a
// concurrent monitorProcessExit clears the live fields before the blocked Prompt
// returns the peer-disconnect error. process is a fallback used only when the
// live h.process has already been cleared/replaced — it is not a general
// "process to stop" reference.
type crashRecoveryPrerequisites struct {
	sessionID           string
	agentType           string
	supportsLoadSession bool
	process             agentProcess
}

func (h *SessionHost) captureCrashRecoveryPrerequisites() crashRecoveryPrerequisites {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return crashRecoveryPrerequisites{
		sessionID:           string(h.sessionID),
		agentType:           h.agentType,
		supportsLoadSession: h.agentSupportsLoadSession,
		process:             h.process,
	}
}

// beginCrashRecovery attempts to start LoadSession-based recovery after an agent crash.
// Returns recovery episode state when recovery is available. agentType and stderr are
// returned even when recovery is unavailable so the caller can use them without
// re-acquiring locks.
func (h *SessionHost) beginCrashRecovery(reqID json.RawMessage, viewerID string) (string, string, agentProcess, recoveryNotify, bool) {
	agentType, stderr, process, _, notify, ok := h.beginCrashRecoveryWithPrerequisites(reqID, viewerID, crashRecoveryPrerequisites{})
	return agentType, stderr, process, notify, ok
}

func (h *SessionHost) beginCrashRecoveryWithPrerequisites(reqID json.RawMessage, viewerID string, captured crashRecoveryPrerequisites) (string, string, agentProcess, []string, recoveryNotify, bool) {
	stderr := redactAgentDiagnosticText(h.peekStderr())
	h.mu.Lock()
	defer h.mu.Unlock()

	prerequisites := crashRecoveryPrerequisites{
		sessionID:           string(h.sessionID),
		agentType:           h.agentType,
		supportsLoadSession: h.agentSupportsLoadSession,
		process:             h.process,
	}
	if prerequisites.sessionID == "" {
		prerequisites.sessionID = captured.sessionID
	}
	if prerequisites.agentType == "" {
		prerequisites.agentType = captured.agentType
	}
	if !prerequisites.supportsLoadSession {
		prerequisites.supportsLoadSession = captured.supportsLoadSession
	}
	if prerequisites.process == nil {
		prerequisites.process = captured.process
	}
	missing := missingCrashRecoveryPrerequisites(prerequisites)
	if len(missing) > 0 {
		return prerequisites.agentType, stderr, nil, missing, nil, false
	}

	h.promptMu.Lock()
	attempt := h.promptAttempt
	// Admission precedes invocation. Pin this certainty to the recovery episode;
	// a later prompt must not change the notice for this interrupted one.
	h.crashPromptUnsent = attempt != nil && !attempt.invoked
	h.promptMu.Unlock()
	once := &sync.Once{}
	notify := func(stopReason string, err error) {
		once.Do(func() {
			if attempt != nil {
				attempt.complete(h, stopReason, err)
				return
			}
			h.notifyPromptComplete(stopReason, err)
		})
	}
	process := prerequisites.process
	if process != nil {
		process.SetRecoveryNotify(notify)
	}
	h.crashRecoveryInProgress = true
	h.crashStderr = stderr
	h.crashAgentType = prerequisites.agentType
	h.crashSessionID = prerequisites.sessionID
	h.crashPromptReqID = append(json.RawMessage(nil), reqID...)
	h.crashPromptViewerID = viewerID
	// The interrupted turn no longer owns a live peer. Stop its prompting
	// heartbeat before recovery starts; otherwise it overwrites the recovered
	// idle report until the stale-turn sleep bound. Admission is still held by
	// this attempt, so this cannot cancel a replacement turn's reporter.
	h.stopPromptActivityRereport()
	h.setStatusLocked(HostStarting)
	h.statusErr = ""
	h.armCrashRecoveryWatchdogLocked(notify)
	return prerequisites.agentType, stderr, process, nil, notify, true
}

func missingCrashRecoveryPrerequisites(prerequisites crashRecoveryPrerequisites) []string {
	missing := make([]string, 0, 3)
	if prerequisites.sessionID == "" {
		missing = append(missing, "acpSessionId")
	}
	if !prerequisites.supportsLoadSession {
		missing = append(missing, "loadSessionCapability")
	}
	if prerequisites.agentType == "" {
		missing = append(missing, "agentType")
	}
	return missing
}

type crashRecoverySnapshot struct {
	inProgress     bool
	stderr         string
	agentType      string
	sessionID      string
	promptReqID    json.RawMessage
	promptViewerID string
	promptUnsent   bool
}

func (h *SessionHost) crashRecoverySnapshotLocked() crashRecoverySnapshot {
	return crashRecoverySnapshot{
		inProgress:     h.crashRecoveryInProgress,
		stderr:         h.crashStderr,
		agentType:      h.crashAgentType,
		sessionID:      h.crashSessionID,
		promptReqID:    append(json.RawMessage(nil), h.crashPromptReqID...),
		promptViewerID: h.crashPromptViewerID,
		promptUnsent:   h.crashPromptUnsent,
	}
}

func (h *SessionHost) clearCrashRecoveryLocked() {
	h.crashRecoveryInProgress = false
	h.crashStderr = ""
	h.crashAgentType = ""
	h.crashSessionID = ""
	h.crashPromptReqID = nil
	h.crashPromptViewerID = ""
	h.crashPromptUnsent = false
}

func (h *SessionHost) recoveryWatchdogTimeout() time.Duration {
	if h.config.RecoveryWatchdogTimeout > 0 {
		return h.config.RecoveryWatchdogTimeout
	}
	return DefaultRecoveryWatchdogTimeout
}

func (h *SessionHost) restartDecayWindow() time.Duration {
	if h.config.RestartDecayWindow > 0 {
		return h.config.RestartDecayWindow
	}
	return DefaultRestartDecayWindow
}

func (h *SessionHost) armCrashRecoveryWatchdogLocked(notify recoveryNotify) {
	timeout := h.recoveryWatchdogTimeout()
	if timeout <= 0 {
		return
	}
	h.crashRecoveryEpoch++
	h.promptMu.Lock()
	attempt := h.promptAttempt
	h.promptMu.Unlock()
	go h.watchCrashRecovery(timeout, notify, h.crashRecoveryEpoch, attempt)
}

func (h *SessionHost) watchCrashRecovery(timeout time.Duration, notify recoveryNotify, epoch uint64, attempt *promptAttempt) {
	timer := time.NewTimer(timeout)
	defer timer.Stop()

	select {
	case <-h.lifecycleContext().Done():
		return
	case <-timer.C:
	}

	h.finishCrashRecoveryTimeout(timeout, notify, epoch, attempt)
}

func (h *SessionHost) finishCrashRecoveryTimeout(timeout time.Duration, notify recoveryNotify, epoch uint64, attempt *promptAttempt) {
	h.evictionDecisionMu.Lock()
	defer h.evictionDecisionMu.Unlock()
	h.mu.RLock()
	active := h.crashRecoveryInProgress && h.crashRecoveryEpoch == epoch
	h.mu.RUnlock()
	if !active {
		return
	}
	if h.parkRecoveryWatchdogForEviction(func() { h.finishCrashRecoveryTimeout(timeout, notify, epoch, attempt) }, attempt) {
		return
	}
	message := fmt.Sprintf("Agent crash recovery timed out after %s", timeout)
	err := fmt.Errorf("%s", message)

	h.mu.Lock()
	if !h.crashRecoveryInProgress || h.crashRecoveryEpoch != epoch {
		h.mu.Unlock()
		return
	}
	snapshot := h.crashRecoverySnapshotLocked()
	process := h.process
	h.clearCurrentAgentSessionLocked()
	h.clearCrashRecoveryLocked()
	h.setStatusLocked(HostError)
	h.statusErr = message
	h.mu.Unlock()

	if process != nil {
		go func() {
			if stopErr := process.Stop(); stopErr != nil {
				slog.Warn("Recovery watchdog failed to stop agent process", "error", stopErr)
			}
		}()
	}

	h.finishCrashRecoveryFailure(snapshot, message, err, notify)
	h.broadcastAgentStatus(StatusError, snapshot.agentType, message)
	h.reportActivity("error")
}

func (h *SessionHost) stopCrashedProcessForRecovery(proc agentProcess) {
	h.mu.Lock()
	if h.process != proc || !h.crashRecoveryInProgress {
		h.mu.Unlock()
		return
	}
	h.mu.Unlock()

	// We deliberately drop h.mu before calling proc.Stop() so a potentially
	// long Stop() does not block readers of h.mu. This opens a benign TOCTOU
	// window: monitorProcessExit may restart the agent and replace h.process
	// between the unlock and Stop(). That is safe because we act on the
	// captured `proc` (the old, crashed process) rather than h.process, and
	// AgentProcess.Stop() is idempotent on an already-stopped/exited process.
	if err := proc.Stop(); err != nil {
		slog.Warn("Failed to stop crashed ACP agent process for recovery", "error", err)
	}
}

func (h *SessionHost) crashReport(snapshot crashRecoverySnapshot, recovered bool, recoveryErr string) AgentCrashReportMessage {
	agentType := snapshot.agentType
	if agentType == "" {
		agentType = h.AgentType()
	}
	displayName := agentDisplayName(agentType)

	message := fmt.Sprintf("The %s agent crashed unexpectedly. SAM recovered your session automatically. You can continue your conversation.", displayName)
	if !recovered {
		message = fmt.Sprintf("The %s agent crashed unexpectedly. SAM could not recover the session automatically.", displayName)
	}
	if snapshot.promptUnsent {
		message += " Your last message was not sent."
		if recovered {
			message += " Please send it again."
		}
	}

	// snapshot.sessionID (the ACP session UUID) is intentionally NOT included in
	// the broadcast crash report: it is an internal recovery identifier and must
	// not be exposed to browser viewers. Only redacted stderr and fixed-token
	// diagnostics are surfaced.
	return AgentCrashReportMessage{
		Type:            MsgAgentCrashReport,
		AgentType:       agentType,
		Recovered:       recovered,
		Message:         message,
		Attribution:     fmt.Sprintf("The crash points to a bug in %s's agent process, not SAM's workspace runner.", displayName),
		Stderr:          redactAgentDiagnosticText(snapshot.stderr),
		StderrTruncated: len(snapshot.stderr) >= h.config.StderrBufferBytes,
		Suggestion:      fmt.Sprintf("Please report this to %s with the redacted debugging information above. Review diagnostics before sharing them outside your team.", agentVendorName(agentType)),
		Timestamp:       time.Now().UTC(),
		RecoveryError:   recoveryErr,
	}
}

func agentDisplayName(agentType string) string {
	switch agentType {
	case "openai-codex":
		return "Codex"
	case "claude-code":
		return "Claude Code"
	case "opencode":
		return "OpenCode"
	case "amp":
		return "Amp"
	default:
		if agentType == "" {
			return "agent"
		}
		return agentType
	}
}

func agentVendorName(agentType string) string {
	switch agentType {
	case "openai-codex":
		return "OpenAI"
	case "claude-code":
		return "Anthropic"
	default:
		return agentDisplayName(agentType)
	}
}
