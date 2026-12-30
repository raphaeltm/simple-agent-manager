package acp

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// PromptTerminalObserver receives the terminal state of one accepted prompt.
// It is used by the VM HTTP delivery protocol to durably complete a receipt.
// Implementations must return quickly; notification runs asynchronously.
type PromptTerminalObserver func(stopReason string, promptErr error)

// PromptCompletionContext is immutable categorical attribution captured before release.
type PromptCompletionContext struct {
	AgentSessionID       string
	CredentialGeneration int64
	PromptAttemptID      uint64
	StartedAt            int64
	Housekeeping         bool // see AcceptedPrompt.MarkHousekeeping
}

type promptAttempt struct {
	// invoked is guarded by SessionHost.promptMu; admission alone has not consumed input.
	invoked              bool
	stateProbe           *agentStateProbe // promptMu: only the current filesystem check
	id                   uint64
	credentialGeneration int64
	credentialReference  string
	// ctx is the exact outgoing Prompt attempt lifetime. The ACP SDK creates
	// inbound RequestPermission contexts from the connection instead, so nested
	// permission work must explicitly inherit this context.
	ctx context.Context
	// deliveryID is the control-plane prompt delivery that created this
	// attempt, empty for viewer prompts. Immutable after beginPrompt.
	deliveryID string
	// messageID is the control-plane user message that opened this prompt.
	// Set before the agent RPC starts; empty for prompts without a trusted row.
	messageID           string
	startedAt           time.Time
	cancel              context.CancelFunc
	done                chan struct{}
	rpcDone             chan struct{}
	terminalMu          sync.Mutex
	terminal            bool
	checkpointOwned     bool
	observer            PromptTerminalObserver
	checkpointRequested atomic.Bool
	housekeeping        atomic.Bool
	guardedCancel       atomic.Bool // guarded stop/process monitor owns terminal activity
}

type checkpointRolloverEpisode struct {
	sessionID    string
	attempt      *promptAttempt
	result       chan CheckpointRolloverResult
	operationCtx context.Context
	forced       bool
	decisionMu   sync.Mutex
	outcome      sync.Once
	terminal     atomic.Bool
	finalResult  CheckpointRolloverResult
}

// complete is the checkpoint episode's linearization point. A terminal caller
// that wins permanently suppresses process-exit restart for this episode; a
// successful strict resume that wins cannot be overturned by a later deadline.
func (e *checkpointRolloverEpisode) complete(result CheckpointRolloverResult, terminal bool) bool {
	e.decisionMu.Lock()
	defer e.decisionMu.Unlock()
	return e.completeLocked(result, terminal)
}

func (e *checkpointRolloverEpisode) completeLocked(result CheckpointRolloverResult, terminal bool) bool {
	won := false
	e.outcome.Do(func() {
		won = true
		e.finalResult = result
		if terminal {
			e.terminal.Store(true)
		}
		e.result <- result
	})
	return won
}

// completeStrictResume atomically orders the checkpoint outcome after the
// prompt attempt's terminal arbiter. Natural completion or user cancellation
// therefore wins as superseded; an already-terminal episode can never publish
// a later successful resume.
func (e *checkpointRolloverEpisode) completeStrictResume(h *SessionHost, result CheckpointRolloverResult) (CheckpointRolloverResult, bool) {
	e.decisionMu.Lock()
	defer e.decisionMu.Unlock()
	if e.terminal.Load() {
		return e.finalResult, false
	}
	if !e.attempt.completeCheckpoint(h, checkpointPreemptedStopReason, nil) {
		superseded := CheckpointRolloverResult{State: "superseded", ACPSessionID: e.sessionID}
		e.completeLocked(superseded, true)
		return superseded, false
	}
	e.completeLocked(result, false)
	return result, true
}

// completeEviction supersedes checkpoint ownership only for a committed eviction.
func (a *promptAttempt) completeEviction(h *SessionHost) bool {
	a.terminalMu.Lock()
	if a.terminal {
		a.terminalMu.Unlock()
		return false
	}
	a.checkpointOwned = false
	a.terminal = true
	a.terminalMu.Unlock()
	a.publishCompletion(h, EvictedStopReason, errWorkspaceEvicted, nil)
	return true
}

func (e *checkpointRolloverEpisode) completeEviction(h *SessionHost) bool {
	e.decisionMu.Lock()
	defer e.decisionMu.Unlock()
	won := e.attempt.completeEviction(h)
	e.completeLocked(CheckpointRolloverResult{State: "superseded", ACPSessionID: e.sessionID}, true)
	return won
}

// supersedeIfSettled resolves a checkpoint caller after another terminal owner won.
func (e *checkpointRolloverEpisode) supersedeIfSettled(h *SessionHost, stopped bool) bool {
	e.decisionMu.Lock()
	defer e.decisionMu.Unlock()
	if !stopped && !e.attempt.isTerminal() {
		return false
	}
	if stopped {
		if !e.attempt.completeCheckpoint(h, "cancelled", context.Canceled) {
			e.attempt.complete(h, "cancelled", context.Canceled)
		}
	}
	e.completeLocked(CheckpointRolloverResult{State: "superseded", ACPSessionID: e.sessionID}, true)
	return true
}

// completeFailure orders a checkpoint verdict against committed eviction.
func (e *checkpointRolloverEpisode) completeFailure(h *SessionHost, result CheckpointRolloverResult, cause error, owned bool) bool {
	e.decisionMu.Lock()
	defer e.decisionMu.Unlock()
	if e.terminal.Load() {
		return false
	}
	var won bool
	if owned {
		won = e.attempt.completeCheckpoint(h, fatalErrorStopReason, cause)
	} else {
		won = e.attempt.complete(h, fatalErrorStopReason, cause)
	}
	if !won {
		e.completeLocked(CheckpointRolloverResult{State: "superseded", ACPSessionID: e.sessionID}, true)
		return false
	}
	e.completeLocked(result, true)
	return true
}

func (a *promptAttempt) complete(h *SessionHost, stopReason string, promptErr error) bool {
	return a.completeWith(h, stopReason, promptErr, nil)
}

func (a *promptAttempt) completeWith(h *SessionHost, stopReason string, promptErr error, finalize func()) bool {
	a.terminalMu.Lock()
	if a.terminal || a.checkpointOwned {
		a.terminalMu.Unlock()
		return false
	}
	a.terminal = true
	a.terminalMu.Unlock()
	a.publishCompletion(h, stopReason, promptErr, finalize)
	return true
}

func (a *promptAttempt) isTerminal() bool {
	a.terminalMu.Lock()
	defer a.terminalMu.Unlock()
	return a.terminal
}

// logFields adds the attempt's delivery identity to lifecycle log fields. Safe
// on a nil attempt so callers can log a cancel whose attempt already settled.
func (a *promptAttempt) logFields(fields map[string]interface{}) map[string]interface{} {
	if a != nil && a.deliveryID != "" {
		fields["deliveryId"] = a.deliveryID
	}
	return fields
}

func (a *promptAttempt) claimCheckpointTerminal() bool {
	a.terminalMu.Lock()
	defer a.terminalMu.Unlock()
	if a.terminal || a.checkpointOwned {
		return false
	}
	a.checkpointOwned = true
	return true
}

func (a *promptAttempt) completeCheckpoint(h *SessionHost, stopReason string, promptErr error) bool {
	a.terminalMu.Lock()
	if a.terminal || !a.checkpointOwned {
		a.terminalMu.Unlock()
		return false
	}
	a.checkpointOwned = false
	a.terminal = true
	a.terminalMu.Unlock()
	a.publishCompletion(h, stopReason, promptErr, nil)
	return true
}

// errPromptEndedBeforeAdmission refuses a reserved prompt that a stop, cancel, process exit or
// checkpoint ended before its turn was put on record. Its own completion already released the host.
var errPromptEndedBeforeAdmission = errors.New("prompt ended before admission")

// admitOnRecord puts a reserved prompt's turn on record while the attempt is still open, under
// terminalMu, so the write and any completion are ordered. A completion that came first wins: record
// is not called, the attempt is left to it, and the caller is refused. A record that fails closes the
// attempt here and gives the host back. Nothing of the prompt was mirrored or reported, so no
// completion is published; a completion that comes later finds the attempt terminal. Either way the
// attempt is closed once, and a cancelled turn is never left on record.
func (a *promptAttempt) admitOnRecord(h *SessionHost, record func() error) error {
	a.terminalMu.Lock()
	if a.terminal || a.checkpointOwned {
		a.terminalMu.Unlock()
		return errPromptEndedBeforeAdmission
	}
	if err := record(); err != nil {
		a.terminal = true
		a.terminalMu.Unlock()
		h.releasePrompt(a)
		close(a.done)
		return err
	}
	a.terminalMu.Unlock()
	return nil
}

// noteTurnStarted tells the host's owner that a turn began, only while the attempt is open. A process
// exit or a cancel can complete it first; its OnTurnEnded has then run already, and a later start
// would stay on record as a turn in progress. Under terminalMu, a completion that comes later waits,
// and its OnTurnEnded follows this.
func (a *promptAttempt) noteTurnStarted(h *SessionHost) {
	cb := h.config.OnTurnStarted
	if cb == nil || a.housekeeping.Load() {
		return
	}
	a.terminalMu.Lock()
	defer a.terminalMu.Unlock()
	if !a.terminal {
		cb()
	}
}

func (a *promptAttempt) publishCompletion(h *SessionHost, stopReason string, promptErr error, finalize func()) {
	// Release the admission gate before publishing the terminal status. The
	// public AcceptPrompt path also requires HostReady, so the intermediate
	// prompting/starting/error status cannot admit a new prompt.
	completion := PromptCompletionContext{AgentSessionID: h.config.SessionID, CredentialGeneration: a.credentialGeneration, PromptAttemptID: a.id, StartedAt: a.startedAt.UnixMilli(), Housekeeping: a.housekeeping.Load()}
	if cb := h.config.OnTurnEnded; cb != nil && !a.housekeeping.Load() {
		cb(promptErr == nil && stopReason == string(acpsdk.StopReasonEndTurn))
	}
	h.releasePrompt(a)
	if finalize != nil {
		finalize()
	}
	close(a.done)
	if cb := h.config.OnPromptCompleteWithContext; cb != nil {
		go cb(stopReason, promptErr, completion)
	} else if cb := h.config.OnPromptComplete; cb != nil {
		go cb(stopReason, promptErr)
	}
	if a.observer != nil {
		go a.observer(stopReason, promptErr)
	}
}
