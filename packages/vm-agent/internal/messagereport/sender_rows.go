package messagereport

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
)

// sendRowsIndividually settles a rejected batch row by row. A row the control
// plane refuses is dropped on its own; a verdict about the whole session or
// workspace settles every row at once.
func (r *Reporter) sendRowsIndividually(url, token, wsID string, batch []outboxRow) error {
	ctx, cancel := r.contextUntilStop()
	defer cancel()

	// kept holds the rows that are still queued: delivered rows stay in the
	// outbox until the whole batch settles, rejected rows are deleted.
	kept := make([]outboxRow, 0, len(batch))
	for i, row := range batch {
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("shutdown while sending rows individually: %w", err)
		}

		err := r.sendRow(ctx, url, token, row)
		switch verdict := err.(type) {
		case nil:
			kept = append(kept, row)
		case rowRejectedError:
			r.discardRejectedRow(row, verdict)
		case rowTransientError:
			verdict.stillQueued = append(kept, batch[i:]...)
			return verdict
		case sessionClosedError:
			return r.quarantineUndeliverableSession(batch, wsID, verdict.reason)
		case sessionMessageLimitError:
			r.markMessageLimitReached(batch, verdict.responseBody)
			return nil
		case credentialRejectedError:
			// Rows already sent are resent with the next token; the control plane
			// dedupes them by message id.
			return r.credentialRejected(token, verdict.responseBody)
		case terminalPersistenceError:
			r.markTerminalPersistenceFailure(batch, verdict.statusCode, verdict.responseBody)
			return nil
		default:
			return err
		}
	}
	return nil
}

// sendRow sends one row on its own and, if the control plane still rejects it
// as too large, sends its omitted form instead.
func (r *Reporter) sendRow(ctx context.Context, url, token string, row outboxRow) error {
	candidates := []apiMessage{
		rowToAPIMessage(row),
		omittedForTransport(row.message()).toAPIMessage(row.id),
	}
	var tooLarge rowRejectedError
	for i, candidate := range candidates {
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("shutdown while sending a row: %w", err)
		}

		answer, postErr, err := r.postFallbackCandidate(ctx, url, token, candidate)
		if err != nil {
			return err
		}
		tryNext, resultErr := fallbackCandidateResult(row, i, answer, postErr)
		if !tryNext {
			return resultErr
		}
		tooLarge = rowRejectedError{statusCode: answer.status, responseBody: answer.body}
	}
	// Even the omitted form is too large for the control plane: nothing smaller exists.
	return tooLarge
}

func (r *Reporter) postFallbackCandidate(ctx context.Context, url, token string, candidate apiMessage) (controlPlaneAnswer, error, error) {
	body, err := buildBatchPayload([]apiMessage{candidate})
	if err != nil {
		return controlPlaneAnswer{}, nil, fmt.Errorf("marshal fallback payload: %w", err)
	}
	answer, postErr := r.doPostWithContext(ctx, url, token, body)
	return answer, postErr, nil
}

// fallbackCandidateResult settles one row's candidate. As in
// handleBatchResponse, only SAM's own refusal may drop the row or stop delivery;
// any other answer is a transient error and the row stays queued.
func fallbackCandidateResult(row outboxRow, candidateIndex int, answer controlPlaneAnswer, postErr error) (tryNext bool, err error) {
	if errors.Is(postErr, errNodeCallbacksPaused) {
		return false, postErr
	}
	if closed, ok := sessionClosure(answer, postErr); ok {
		return false, closed
	}
	statusCode, responseBody := answer.status, answer.body
	if postErr == nil && statusCode >= 200 && statusCode < 300 {
		logFallbackSuccess(row, candidateIndex)
		return false, nil
	}
	if !answer.samRefusal {
		// Never put the body in the error: an intermediary's page may reflect
		// request data.
		return false, rowTransientError{statusCode: statusCode, postErr: postErr}
	}
	if statusCode == http.StatusBadRequest && answer.payloadTooLarge {
		return true, nil
	}
	if statusCode == http.StatusConflict {
		return false, sessionMessageLimitError{responseBody: responseBody}
	}
	if statusCode == http.StatusUnauthorized {
		return false, credentialRejectedError{responseBody: responseBody}
	}
	if isTerminalBatchResponse(statusCode) {
		return false, terminalPersistenceError{statusCode: statusCode, responseBody: responseBody}
	}
	if statusCode == http.StatusBadRequest {
		return false, rowRejectedError{statusCode: statusCode, responseBody: responseBody}
	}
	return false, rowTransientError{statusCode: statusCode, postErr: postErr}
}

// rowTransientError means a row got no verdict from SAM: a server error, a
// transport error or an answer that is not SAM's. The row stays queued and the
// batch is retried with back-off (handleBatchResponse).
type rowTransientError struct {
	statusCode int
	postErr    error
	// stillQueued is set by sendRowsIndividually: the batch's rows that are
	// still in the outbox, in order, so a retry never resends a rejected row.
	stillQueued []outboxRow
}

func (e rowTransientError) Error() string {
	return fmt.Sprintf("transient error sending a row status=%d err=%v", e.statusCode, e.postErr)
}

func (e rowTransientError) Unwrap() error { return e.postErr }

func logFallbackSuccess(row outboxRow, candidateIndex int) {
	if candidateIndex == 0 {
		return
	}
	slog.Warn("messagereport: control plane limits are below the reporter's; delivered omitted marker",
		"messageId", row.messageID,
		"role", row.role,
	)
}
