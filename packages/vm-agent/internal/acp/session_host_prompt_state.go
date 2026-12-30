package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// --- Internal: helpers ---

func (h *SessionHost) currentSessionState() (SessionHostStatus, string, string) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.status, h.agentType, h.statusErr
}

// PromptTimeout returns the effective session deadline. Task-managed sessions
// use control-plane stall classification and the absolute ceiling instead.
func (h *SessionHost) PromptTimeout() time.Duration {
	if h.config.TaskManaged {
		return 0
	}
	return h.config.PromptTimeout
}

func (h *SessionHost) promptCancelGracePeriod() time.Duration {
	if h.config.PromptCancelGracePeriod > 0 {
		return h.config.PromptCancelGracePeriod
	}
	return DefaultPromptCancelGracePeriod
}

func (h *SessionHost) beginPrompt(cancel context.CancelFunc, observer PromptTerminalObserver) (*promptAttempt, bool) {
	return h.beginPromptForDelivery(context.Background(), cancel, "", observer)
}

func (h *SessionHost) beginPromptForDelivery(ctx context.Context, cancel context.CancelFunc, deliveryID string, observer PromptTerminalObserver) (*promptAttempt, bool) {
	return h.beginPromptForDeliveryWithMessageID(ctx, cancel, deliveryID, "", observer)
}

func (h *SessionHost) beginPromptForDeliveryWithMessageID(ctx context.Context, cancel context.CancelFunc, deliveryID, messageID string, observer PromptTerminalObserver) (*promptAttempt, bool) {
	h.promptMu.Lock()
	defer h.promptMu.Unlock()
	if h.promptInFlight || h.evictionPending || h.evictionReplayPending > 0 || h.guardedCancelPending || h.credentialRestartProcess != nil {
		return nil, false
	}
	h.promptInFlight = true
	startedAt := h.now()
	// Epochs used by guarded controls must differ even for consecutive turns
	// accepted within one clock millisecond.
	if h.promptAttempt != nil && startedAt.UnixMilli() <= h.promptAttempt.startedAt.UnixMilli() {
		startedAt = h.promptAttempt.startedAt.Add(time.Millisecond)
	}
	promptID := atomic.AddUint64(&h.promptSeq, 1)
	attempt := &promptAttempt{
		id:         promptID,
		ctx:        ctx,
		startedAt:  startedAt,
		cancel:     cancel,
		deliveryID: deliveryID,
		messageID:  messageID,
		done:       make(chan struct{}),
		rpcDone:    make(chan struct{}),
		observer:   observer,
	}
	if attr, ok := h.credentialAttributionSnapshot(); ok {
		attempt.credentialGeneration = attr.CredentialGeneration
		attempt.credentialReference = attr.CredentialReference
	}
	h.promptAttempt = attempt

	h.promptCancelMu.Lock()
	h.promptCancel = cancel
	h.activePromptID = promptID
	h.promptCancelRequested = false
	h.promptCancelMu.Unlock()
	return attempt, true
}

// UnlessPromptHeld runs fn only while no prompt holds the host, and reports whether it ran. A prompt
// is admitted under the same lock (beginPromptForDeliveryWithMessageID), so none can be admitted
// between the check and fn: the server ends a chat's turn on record this way, without ending the
// turn of a message admitted but not yet running, which still reads as ready. A housekeeping prompt
// (SAM's own question) does not count: it keeps no turn of its own.
func (h *SessionHost) UnlessPromptHeld(fn func()) bool {
	h.promptMu.Lock()
	defer h.promptMu.Unlock()
	if h.promptInFlight && (h.promptAttempt == nil || !h.promptAttempt.housekeeping.Load()) {
		return false
	}
	fn()
	return true
}

func (h *SessionHost) activePromptAttempt() (*promptAttempt, bool) {
	h.promptMu.Lock()
	defer h.promptMu.Unlock()
	if !h.promptInFlight || h.promptAttempt == nil {
		return nil, false
	}
	return h.promptAttempt, true
}

func (h *SessionHost) releasePrompt(attempt *promptAttempt) {
	h.promptMu.Lock()
	if h.promptAttempt == attempt {
		h.promptInFlight = false
	}
	h.promptMu.Unlock()

	h.promptCancelMu.Lock()
	if h.activePromptID == attempt.id {
		h.activePromptID = 0
		h.promptCancel = nil
		h.promptCancelRequested = false
	}
	h.promptCancelMu.Unlock()
}

// promptAttemptByID returns the current attempt only when its identity
// matches. It never fabricates an attempt: in-flight prompt state does not
// survive a vm-agent restart, so an unknown ID is always a settled prompt.
func (h *SessionHost) promptAttemptByID(promptID uint64) *promptAttempt {
	h.promptMu.Lock()
	defer h.promptMu.Unlock()
	if h.promptAttempt != nil && h.promptAttempt.id == promptID {
		return h.promptAttempt
	}
	return nil
}

func (h *SessionHost) activePromptStartedAt() (time.Time, bool) {
	h.promptMu.Lock()
	defer h.promptMu.Unlock()
	if !h.promptInFlight || h.promptAttempt == nil {
		return time.Time{}, false
	}
	return h.promptAttempt.startedAt, true
}

func (h *SessionHost) isPromptActive(promptID uint64) bool {
	h.promptCancelMu.Lock()
	defer h.promptCancelMu.Unlock()
	return h.activePromptID == promptID
}

func (h *SessionHost) isPromptCancelRequested(promptID uint64) bool {
	h.promptCancelMu.Lock()
	defer h.promptCancelMu.Unlock()
	return h.activePromptID == promptID && h.promptCancelRequested
}

func (h *SessionHost) watchPromptTimeout(
	attempt *promptAttempt,
	promptCtx context.Context,
	done <-chan struct{},
	viewerID string,
	reqID json.RawMessage,
	timeout time.Duration,
) {
	select {
	case <-done:
		return
	case <-promptCtx.Done():
		if !errors.Is(promptCtx.Err(), context.DeadlineExceeded) {
			return
		}
		msg := fmt.Sprintf("Prompt timed out after %s", timeout)
		h.finishPromptTimeout(attempt, viewerID, reqID, msg)
	}
}

// A viewer timeout is terminal too: park its notification with the force-stop.
func (h *SessionHost) finishPromptTimeout(attempt *promptAttempt, viewerID string, reqID json.RawMessage, message string) {
	h.evictionDecisionMu.Lock()
	defer h.evictionDecisionMu.Unlock()
	h.finishPromptTimeoutLocked(attempt, viewerID, reqID, message)
}

// Caller owns evictionDecisionMu.
func (h *SessionHost) finishPromptTimeoutLocked(attempt *promptAttempt, viewerID string, reqID json.RawMessage, message string) {
	if attempt == nil || attempt.isTerminal() {
		return
	}
	if h.parkPromptCrashForEviction("prompt_timeout", func() { h.finishPromptTimeout(attempt, viewerID, reqID, message) }, attempt) {
		return
	}
	h.sendJSONRPCErrorToViewer(viewerID, reqID, -32603, message)
	h.triggerPromptForceStopIfStuckLocked(attempt, message)
}

// triggerPromptForceStopIfStuck acts only on the exact attempt a watchdog was
// armed for, and only while that attempt is still the current, non-terminal
// one. A watchdog outliving its attempt is a no-op: it must never touch a
// later prompt (see idea 01M31M9G3T4SEWT9ZW1BM4QKZ3).
func (h *SessionHost) triggerPromptForceStopIfStuck(attempt *promptAttempt, reason string) {
	h.evictionDecisionMu.Lock()
	defer h.evictionDecisionMu.Unlock()
	h.triggerPromptForceStopIfStuckLocked(attempt, reason)
}

// Caller owns evictionDecisionMu, including the viewer-timeout path.
func (h *SessionHost) triggerPromptForceStopIfStuckLocked(attempt *promptAttempt, reason string) {
	if attempt == nil {
		return
	}
	h.promptMu.Lock()
	current := h.promptAttempt
	h.promptMu.Unlock()
	var currentID uint64
	if current != nil {
		currentID = current.id
	}
	cancelRequested := h.isPromptCancelRequested(attempt.id)
	fields := attempt.logFields(map[string]interface{}{
		"reason":          reason,
		"promptId":        attempt.id,
		"currentPromptId": currentID,
		"cancelRequested": cancelRequested,
	})
	if current != attempt || attempt.isTerminal() {
		slog.Info("ACP prompt force-stop skipped: attempt already settled",
			"promptId", attempt.id, "currentPromptId", currentID, "reason", reason)
		return
	}
	// Eviction owns watchdog completion, including cancellation grace expiry.
	// A rollback or park deadline replays the ordinary cancellation/timeout path.
	if h.parkPromptCrashForEviction("prompt_force_stop", func() { h.triggerPromptForceStopIfStuck(attempt, reason) }, attempt) {
		return
	}
	if cancelRequested {
		h.settleStuckPromptCancel(attempt, reason, fields)
		return
	}
	attempt.completeWith(h, fatalErrorStopReason, errors.New(reason), func() {
		h.mu.Lock()
		agentType := h.agentType
		if h.status == HostPrompting || (h.status == HostStarting && attempt.guardedCancel.Load()) {
			h.setStatusLocked(HostError)
			h.statusErr = reason
		}
		h.stopCurrentAgentLocked()
		h.mu.Unlock()

		h.reportLifecycle("error", "ACP prompt force-stopped", fields)
		h.broadcastControl(MsgSessionPromptDone, nil)
		h.broadcastAgentStatus(StatusError, agentType, reason)
		// A hard deadline is a terminal error, never an idle transition.
		h.stopPromptActivityRereport()
		h.reportActivity("error")
	})
}

func (h *SessionHost) setStatus(status SessionHostStatus, errMsg string) {
	h.mu.Lock()
	h.setStatusLocked(status)
	h.statusErr = errMsg
	h.mu.Unlock()
}

func (h *SessionHost) publishPromptingForAttempt(attempt *promptAttempt, expectedConn *acpsdk.ClientSideConnection, sessionID acpsdk.SessionId) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if attempt != nil {
		// Admission captured this exact peer. A completed restart or selection
		// must not let an old request publish activity on its replacement.
		if h.acpConn != expectedConn || h.sessionID != sessionID {
			return false
		}
		// Match the existing eviction/steering lock order. No callbacks or I/O
		// run here; completion releases terminalMu before publishing its verdict.
		h.promptMu.Lock()
		defer h.promptMu.Unlock()
		attempt.terminalMu.Lock()
		defer attempt.terminalMu.Unlock()
		if h.promptAttempt != attempt || !h.promptInFlight || attempt.terminal {
			return false
		}
		// A process monitor or teardown may own a transition before it completes
		// this attempt. Preserve its starting/error/stopped state as well.
		if h.status != HostReady && h.status != HostPrompting {
			return false
		}
	}
	h.setStatusLocked(HostPrompting)
	h.statusErr = ""
	return true
}

func (h *SessionHost) markPromptStarted(attempt *promptAttempt, expectedConn *acpsdk.ClientSideConnection, sessionID acpsdk.SessionId, blockCount int, viewerID string) bool {
	if !h.publishPromptingForAttempt(attempt, expectedConn, sessionID) {
		return false
	}
	h.broadcastControl(MsgSessionPrompting, nil)
	h.reportActivity("prompting")
	h.startPromptActivityRereport()

	fields := attempt.logFields(map[string]interface{}{
		"acpSessionId": string(sessionID),
		"blockCount":   blockCount,
		"viewerId":     viewerID,
	})
	if attempt != nil {
		fields["promptId"] = attempt.id
	}
	slog.Info("ACP: sending Prompt", "sessionID", string(sessionID), "blockCount", blockCount, "promptId", fields["promptId"])
	h.reportLifecycle("info", "ACP Prompt started", fields)
	return true
}
