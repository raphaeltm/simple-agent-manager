package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"
)

// Published only during an actual prompt filesystem check. h.promptMu guards
// this record; h.mu precedes it whenever the process/connection is inspected.
type agentStateProbe struct {
	process         agentProcess
	cancel          context.CancelFunc
	timeout         time.Duration
	exitObserved    bool
	intentionalExit bool
	priorError      error
	reqID           json.RawMessage
	info            promptStartInfo
}

type agentStateProbeExit struct {
	attempt         *promptAttempt
	budgetExpired   bool
	reqID           json.RawMessage
	info            promptStartInfo
	intentionalExit bool
	priorError      error
}

func (h *SessionHost) checkPromptAgentState(ctx context.Context, req preparedPromptRequest, attempt *promptAttempt, reqID json.RawMessage, info promptStartInfo, priorError ...error) error {
	if req.stateCheck == nil {
		return nil
	}
	probeCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	probe := &agentStateProbe{cancel: cancel, timeout: req.stateCheck.timeout, reqID: append(json.RawMessage(nil), reqID...), info: info}
	if len(priorError) > 0 {
		probe.priorError = priorError[0]
	}
	if err := h.publishPromptStateProbe(req, attempt, probe); err != nil {
		return err
	}
	stateErr := req.stateCheck.check(probeCtx, "prompt")
	h.mu.RLock()
	h.promptMu.Lock()
	interrupted := probe.exitObserved
	retired := probe.intentionalExit || h.acpConn != req.acpConn || h.sessionID != req.sessionID ||
		(probe.process != nil && h.process != probe.process)
	if attempt != nil && attempt.stateProbe == probe {
		attempt.stateProbe = nil
	}
	h.promptMu.Unlock()
	h.mu.RUnlock()
	if retired {
		return errPromptRuntimeRetired
	}
	if interrupted {
		// Only monitorProcessExit's genuine Wait proof can set this flag. The
		// ordinary Run handler retains cancellation/checkpoint/deadline priority.
		return io.EOF
	}
	if stateErr != nil {
		return stateErr
	}
	return nil
}

func (h *SessionHost) publishPromptStateProbe(req preparedPromptRequest, attempt *promptAttempt, probe *agentStateProbe) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.promptMu.Lock()
	defer h.promptMu.Unlock()
	if h.acpConn != req.acpConn || h.sessionID != req.sessionID {
		return errPromptRuntimeRetired // Never invoke a retired prepared connection.
	}
	if h.process != nil && h.stateProbeExitedProcess == h.process {
		intentional := h.stateProbeExitIntentional
		if h.canOwnAgentStateProbeExitLocked(attempt) {
			h.claimAgentStateProbeActivityLocked(attempt)
		}
		if intentional {
			return errPromptRuntimeRetired
		}
		return io.EOF // Genuine Wait proof preceded publication; never start Node.
	}
	if attempt != nil && h.promptAttempt == attempt && h.promptInFlight &&
		h.process != nil {
		probe.process = h.process
		attempt.stateProbe = probe
	}
	return nil
}

// Called only after Wait returned. It never waits while holding lifecycle
// decision locks: Run needs that same arbiter to register ordinary recovery.
func (h *SessionHost) interruptAgentStateProbeForExit(process agentProcess, intentionalStop bool) *agentStateProbeExit {
	h.mu.Lock()
	if h.process == process {
		h.stateProbeExitedProcess = process
		h.stateProbeExitIntentional = intentionalStop
	}
	h.promptMu.Lock()
	attempt := h.promptAttempt
	var probe *agentStateProbe
	if h.process == process && h.canOwnAgentStateProbeExitLocked(attempt) {
		probe = attempt.stateProbe
		if probe != nil && probe.process == process {
			probe.exitObserved = true
			probe.intentionalExit = intentionalStop
			h.claimAgentStateProbeActivityLocked(attempt)
		} else {
			probe = nil
		}
	}
	h.promptMu.Unlock()
	h.mu.Unlock()
	if probe == nil {
		return nil
	}
	probe.cancel()
	result := h.waitForAgentStateProbeExit(attempt, probe.timeout)
	result.reqID, result.info = probe.reqID, probe.info
	result.intentionalExit, result.priorError = intentionalStop, probe.priorError
	return result
}

// The caller holds h.mu and promptMu in that order. These are existing owners,
// not evidence inferred from an arbitrary context cancellation or SDK error.
func (h *SessionHost) canOwnAgentStateProbeExitLocked(attempt *promptAttempt) bool {
	return attempt != nil && h.promptAttempt == attempt && h.promptInFlight && h.status == HostPrompting &&
		h.checkpointRollover == nil && !attempt.checkpointRequested.Load() && !attempt.isTerminal() &&
		(attempt.ctx == nil || attempt.ctx.Err() == nil) && !h.isPromptCancelRequested(attempt.id)
}

func (h *SessionHost) claimAgentStateProbeActivityLocked(attempt *promptAttempt) {
	// The monitor owns terminal activity as soon as the real exit is observed.
	// Cancellation must not publish Ready on a peer already proved to be dead.
	attempt.guardedCancel.Store(true)
	h.setStatusLocked(HostStarting)
	h.statusErr = ""
}

// The caller owns evictionDecisionMu, but holds no h.mu. A control that won
// while the bounded acknowledgement wait expired keeps its existing authority.
// Returning true requests the original session when the monitor still owns a
// dead process; it never changes the factual cause of that process's exit.
func (h *SessionHost) settleAgentStateProbeOwnerLocked(process agentProcess, exit *agentStateProbeExit) bool {
	if exit == nil {
		return false
	}
	h.mu.RLock()
	if h.process != process || h.checkpointRollover != nil || h.crashRecoveryInProgress {
		h.mu.RUnlock()
		return false
	}
	h.promptMu.Lock()
	attempt := exit.attempt
	matched := attempt != nil && h.promptAttempt == attempt
	terminal, cancelRequested := false, false
	var ctxErr error
	if matched {
		terminal = attempt.isTerminal()
		cancelRequested = h.isPromptCancelRequested(attempt.id)
		if attempt.ctx != nil {
			ctxErr = attempt.ctx.Err()
		}
	}
	h.promptMu.Unlock()
	h.mu.RUnlock()
	if !matched {
		return false
	}
	if terminal {
		return true
	}
	if !cancelRequested && ctxErr == nil {
		if exit.intentionalExit && exit.budgetExpired {
			h.finishPromptForRetiredRuntimeLocked(attempt, exit.reqID, exit.info, exit.priorError)
			return true
		}
		return false
	}
	if errors.Is(ctxErr, context.DeadlineExceeded) {
		h.finishPromptTimeoutLocked(attempt, exit.info.viewerID, exit.reqID, agentStateProbeTimeoutMessage(exit.info.timeout))
		return false // The existing timeout owner detached the exited process.
	}
	h.finishPromptCancelledLocked(attempt, exit.reqID, exit.info)
	return true
}

func agentStateProbeTimeoutMessage(timeout time.Duration) string {
	if timeout > 0 {
		return fmt.Sprintf("Prompt timed out after %s", timeout)
	}
	return "Prompt cancelled (context deadline exceeded)"
}

func (h *SessionHost) waitForAgentStateProbeExit(attempt *promptAttempt, budget time.Duration) *agentStateProbeExit {
	if budget <= 0 {
		budget = h.acpPhaseTimeouts().initialize
	}
	result := &agentStateProbeExit{attempt: attempt}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-attempt.rpcDone:
	case <-attempt.done:
	case <-h.lifecycleContext().Done():
	case <-timer.C:
		result.budgetExpired = true
	}
	return result
}
