package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
)

// This is an invocation refusal, not filesystem evidence or a disconnect that
// can authorize crash recovery against the current replacement process.
var errPromptRuntimeRetired = errors.New("agent_prompt_runtime_retired")

// PromptNotSentStopReason means no ACP invocation happened. It does not assert
// that a replacement is healthy or that the task's work is complete.
const PromptNotSentStopReason = "not_sent"

// PromptNotSentErrorCode is the bounded category shared with task callbacks.
const PromptNotSentErrorCode = "agent_prompt_not_sent"

// ErrPromptNotSent identifies SAM's own refusal, not external provider text.
var ErrPromptNotSent = errors.New(PromptNotSentErrorCode + ": Your last message was not sent. Please send it again.")

func (h *SessionHost) finishRetiredProbe(stateError, priorError error, attempt *promptAttempt, reqID json.RawMessage, info promptStartInfo) {
	if errors.Is(stateError, errPromptRuntimeRetired) {
		h.finishPromptForRetiredRuntime(attempt, reqID, info, priorError)
	}
}

func (h *SessionHost) finishPromptForRetiredRuntime(attempt *promptAttempt, reqID json.RawMessage, info promptStartInfo, priorError error, observedContextError ...error) {
	h.evictionDecisionMu.Lock()
	defer h.evictionDecisionMu.Unlock()
	h.finishPromptForRetiredRuntimeLocked(attempt, reqID, info, priorError, observedContextError...)
}

// Caller owns evictionDecisionMu. A refused publication or retired probe must
// not abandon its accepted attempt, nor take the runtime owner's status.
func (h *SessionHost) finishPromptForRetiredRuntimeLocked(attempt *promptAttempt, reqID json.RawMessage, info promptStartInfo, priorError error, observedContextError ...error) {
	if attempt == nil {
		return
	}
	ctxErr := attempt.ctx.Err()
	if len(observedContextError) > 0 {
		// Run cancels its own context after parking. Preserve the actual verdict
		// observed before that cleanup, including an explicitly captured nil.
		ctxErr = observedContextError[0]
	}
	if errors.Is(attempt.ctx.Err(), context.DeadlineExceeded) {
		ctxErr = context.DeadlineExceeded // Cleanup cannot invent this signal.
	}
	if h.parkPromptCrashForEviction("prompt_runtime_retired", func() {
		h.finishPromptForRetiredRuntime(attempt, reqID, info, priorError, ctxErr)
	}, attempt) {
		return
	}
	h.promptMu.Lock()
	current := attempt != nil && h.promptAttempt == attempt && h.promptInFlight
	invoked := current && attempt.invoked
	h.promptMu.Unlock()
	if !current || attempt.isTerminal() {
		return
	}
	cancelRequested := h.isPromptCancelRequested(attempt.id)
	if attempt.checkpointRequested.Load() && !cancelRequested && !errors.Is(ctxErr, context.DeadlineExceeded) {
		return // Strict same-session rollover already owns this attempt.
	}
	failure := h.retiredPromptFailure(attempt, info, priorError, ctxErr, invoked, cancelRequested)
	if failure == nil {
		return
	}
	if attempt.completeWith(h, failure.stopReason, failure.err, func() { h.stopPromptActivityForAttempt(attempt) }) {
		h.broadcastMessage(h.marshalJSONRPCError(reqID, failure.code, failure.message))
	}
}

type retiredPromptFailure struct {
	stopReason string
	err        error
	code       int
	message    string
}

func (h *SessionHost) retiredPromptFailure(attempt *promptAttempt, info promptStartInfo, priorError, ctxErr error, invoked, cancelRequested bool) *retiredPromptFailure {
	failure := &retiredPromptFailure{stopReason: PromptNotSentStopReason, err: ErrPromptNotSent, code: -32603, message: ErrPromptNotSent.Error()}
	if invoked {
		if priorError == nil {
			return nil // This leaf cannot invent an outcome for an invoked RPC.
		}
		failure.err = h.retiredPromptOriginalError(attempt, priorError)
		failure.stopReason = "error"
		failure.message = ClassifyPromptError(failure.err)
		if failure.message == "" {
			failure.message = "agent_prompt_failed"
		}
	}
	if errors.Is(ctxErr, context.DeadlineExceeded) {
		failure.message = "Prompt cancelled (context deadline exceeded)"
		if info.timeout > 0 {
			failure.message = fmt.Sprintf("Prompt timed out after %s", info.timeout)
		}
		failure.stopReason, failure.err = fatalErrorStopReason, context.DeadlineExceeded
	} else if cancelRequested || errors.Is(ctxErr, context.Canceled) {
		failure.message = "Prompt cancelled"
		failure.stopReason, failure.err, failure.code = "cancelled", context.Canceled, -32800
	}
	return failure
}

func (h *SessionHost) retiredPromptOriginalError(attempt *promptAttempt, priorError error) error {
	if limit := h.promptProviderLimit(priorError, credentialAttribution{CredentialReference: attempt.credentialReference, CredentialGeneration: attempt.credentialGeneration}); limit != nil {
		limit.PromptAttemptID = attempt.id
		limit.CredentialGeneration = attempt.credentialGeneration
		return limit
	}
	return priorError
}

func (h *SessionHost) stopPromptActivityForAttempt(attempt *promptAttempt) {
	// completeWith releases admission before its finalizer runs. A replacement
	// can already have a new prompt; never stop that newer attempt's reporter.
	h.promptMu.Lock()
	defer h.promptMu.Unlock()
	if h.promptAttempt == attempt {
		h.stopPromptActivityRereport()
	}
}
