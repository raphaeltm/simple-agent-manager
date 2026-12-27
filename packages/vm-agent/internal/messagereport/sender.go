package messagereport

import (
	"bytes"
	"context"
	cryptorand "crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"math/big"
	"net/http"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/callbackresponse"
)

type apiMessage struct {
	MessageID    string `json:"messageId"`
	SessionID    string `json:"sessionId"`
	Role         string `json:"role"`
	Content      string `json:"content"`
	ToolMetadata string `json:"toolMetadata,omitempty"`
	Timestamp    string `json:"timestamp"`
	Sequence     int64  `json:"sequence"`
	Origin       string `json:"origin,omitempty"`
}

func (m Message) toAPIMessage(sequence int64) apiMessage {
	return apiMessage{
		MessageID:    m.MessageID,
		SessionID:    m.SessionID,
		Role:         m.Role,
		Content:      m.Content,
		ToolMetadata: m.ToolMetadata,
		Timestamp:    m.Timestamp,
		Sequence:     sequence,
		Origin:       m.Origin,
	}
}

func rowToAPIMessage(row outboxRow) apiMessage {
	return row.message().toAPIMessage(row.id) // outbox AUTOINCREMENT id is monotonic
}

func buildBatchPayload(messages []apiMessage) ([]byte, error) {
	return json.Marshal(map[string]interface{}{"messages": messages})
}

func buildBatchBody(batch []outboxRow) ([]byte, error) {
	messages := make([]apiMessage, 0, len(batch))
	for _, row := range batch {
		messages = append(messages, rowToAPIMessage(row))
	}
	return buildBatchPayload(messages)
}

func marshaledBatchSize(batch []outboxRow) (int, error) {
	body, err := buildBatchBody(batch)
	if err != nil {
		return 0, err
	}
	return len(body), nil
}

// sendBatch POSTs the batch to the control plane with exponential backoff.
func (r *Reporter) sendBatch(batch []outboxRow) error {
	if r.nodeDeliveryPaused() {
		return errNodeCallbacksPaused
	}
	token, wsID, messageLimitReached, terminalPersistenceFailure := r.senderState()
	r.mu.Lock()
	blockedSession, blockedReason := r.quarantineBlockedSession, r.quarantineBlockedReason
	r.mu.Unlock()
	if blockedSession == batch[0].sessionID {
		return r.quarantineUndeliverableSession(batch, wsID, blockedReason)
	}
	if messageLimitReached {
		r.deleteBatch(batch)
		return nil
	}
	if terminalPersistenceFailure {
		r.deleteBatch(batch)
		return nil
	}
	if token == "" {
		// No token yet — leave messages in outbox for later.
		return fmt.Errorf("no auth token")
	}
	if wsID == "" {
		// No workspace yet — leave messages in outbox for later.
		return fmt.Errorf("no workspace ID")
	}
	if r.awaitingCredential(token) {
		return errAwaitingCredential
	}

	body, err := buildBatchBody(batch)
	if err != nil {
		return fmt.Errorf("marshal payload: %w", err)
	}

	url := strings.TrimRight(r.cfg.Endpoint, "/") +
		"/api/workspaces/" + wsID + "/messages"
	return r.sendBatchWithRetry(batch, url, token, wsID, body)
}

func (r *Reporter) senderState() (token, workspaceID string, messageLimitReached bool, terminalPersistenceFailure bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.authToken, r.workspaceID, r.messageLimitReached, r.terminalPersistenceFailure
}

func (r *Reporter) sendBatchWithRetry(batch []outboxRow, url, token, wsID string, body []byte) error {
	// Retry with exponential backoff + jitter.
	delay := r.cfg.RetryInitial
	start := time.Now()

	for {
		if err := r.deliveryContext().Err(); err != nil {
			return err
		}
		if r.nodeDeliveryPaused() {
			return errNodeCallbacksPaused
		}
		if r.terminalPersistenceStopped() {
			return nil
		}
		answer, err := r.doPost(url, token, body)
		statusCode := answer.status
		handled, stillQueued, handleErr := r.handleBatchResponse(batch, url, token, wsID, answer, err)
		if handled {
			return handleErr
		}
		if stillQueued != nil {
			// The per-row fallback settled some rows; retry only the rest. Rows
			// SAM rejected are gone from the outbox and must not be resent.
			if len(stillQueued) == 0 {
				return nil
			}
			batch = stillQueued
			if body, err = buildBatchBody(batch); err != nil {
				return fmt.Errorf("marshal payload: %w", err)
			}
		}

		if r.terminalPersistenceStopped() {
			return nil
		}
		if time.Since(start) > r.cfg.RetryMaxElapsed {
			// samAnswer=false names an answer that was not recognisably SAM's
			// (an edge challenge page, a proxy error), retried by design.
			return fmt.Errorf("retries exhausted after %v (last status=%d, samAnswer=%v, err=%v)",
				time.Since(start), statusCode, answer.samRefusal, err)
		}

		if err := r.waitForRetry(delay, statusCode, err); err != nil {
			return err
		}
		delay = r.nextRetryDelay(delay)
	}
}

// handleBatchResponse settles a batch from one answer. When it is not handled
// and stillQueued is non-nil, the per-row fallback settled part of the batch
// and only stillQueued is left to retry. Every verdict that
// stops presenting a token, drops rows or stops delivery (401, 403, 404, 409
// session limit, 410, 400) needs SAM's own refusal (answer.samRefusal). Any
// other answer, such as an edge challenge page or an empty 401, is retried and
// the rows stay queued.
func (r *Reporter) handleBatchResponse(batch []outboxRow, url, token, wsID string, answer controlPlaneAnswer, postErr error) (handled bool, stillQueued []outboxRow, err error) {
	if errors.Is(postErr, errNodeCallbacksPaused) {
		return true, nil, postErr
	}
	if closed, ok := sessionClosure(answer, postErr); ok {
		return true, nil, r.quarantineUndeliverableSession(batch, wsID, closed.reason)
	}
	if postErr == nil && answer.status >= 200 && answer.status < 300 {
		return true, nil, nil
	}
	if !answer.samRefusal {
		return false, nil, nil
	}
	statusCode, responseBody := answer.status, answer.body
	if statusCode == http.StatusUnauthorized {
		return true, nil, r.credentialRejected(token, responseBody)
	}
	if statusCode == http.StatusConflict {
		r.markMessageLimitReached(batch, responseBody)
		return true, nil, nil
	}
	// A rejected batch may hold one oversized or invalid row. Sending each row
	// on its own loses only that row, never its batch-mates.
	if statusCode == http.StatusBadRequest && (len(batch) > 1 || answer.payloadTooLarge) {
		err := r.sendRowsIndividually(url, token, wsID, batch)
		var transient rowTransientError
		if errors.As(err, &transient) {
			// A row got no verdict from SAM. Back off and resend the rows still
			// queued, as for any transient batch answer; SAM dedupes rows it
			// already took by id.
			return false, transient.stillQueued, nil
		}
		return true, nil, err
	}
	if isTerminalBatchResponse(statusCode) {
		r.markTerminalPersistenceFailure(batch, statusCode, responseBody)
		return true, nil, nil
	}
	if statusCode == http.StatusBadRequest {
		r.discardRejectedRow(batch[0], rowRejectedError{statusCode: statusCode, responseBody: responseBody})
		return true, nil, nil
	}
	return false, nil, nil
}

// sessionClosure recognizes a response saying the batch's chat session will
// never accept messages from this workspace: 204 when the workspace or session
// stopped accepting writes, or SAM's session-mismatch refusal when the
// workspace is now linked to another session.
func sessionClosure(answer controlPlaneAnswer, postErr error) (sessionClosedError, bool) {
	switch {
	case postErr == nil && answer.status == http.StatusNoContent:
		return sessionClosedError{reason: "workspace or session no longer accepts messages"}, true
	case answer.samRefusal && answer.status == http.StatusBadRequest && answer.sessionMismatch:
		return sessionClosedError{reason: "workspace is linked to another session"}, true
	}
	return sessionClosedError{}, false
}

// discardRejectedRow drops one row the control plane refuses in every form.
func (r *Reporter) discardRejectedRow(row outboxRow, rejection rowRejectedError) {
	slog.Warn("messagereport: control plane rejected a message, discarding it",
		"messageId", row.messageID,
		"sessionId", row.sessionID,
		"role", row.role,
		"statusCode", rejection.statusCode,
		"responseBody", rejection.responseBody,
	)
	r.deleteBatch([]outboxRow{row})
}

// isTerminalBatchResponse is true when the control plane says the workspace or
// session will never accept these messages. 401 is not terminal: it rejects the
// token, which can be replaced (see credential.go).
func isTerminalBatchResponse(statusCode int) bool {
	return statusCode == http.StatusForbidden ||
		statusCode == http.StatusNotFound ||
		statusCode == http.StatusGone
}

func (r *Reporter) waitForRetry(delay time.Duration, statusCode int, err error) error {
	select {
	case <-r.stopC:
		return fmt.Errorf("shutdown during retry")
	default:
	}

	jitter := retryJitter(delay)
	sleepDur := delay + jitter
	slog.Info("messagereport: retrying after backoff",
		"delay", sleepDur, "statusCode", statusCode, "err", err)

	timer := time.NewTimer(sleepDur)
	select {
	case <-timer.C:
		return nil
	case <-r.stopC:
		timer.Stop()
		return fmt.Errorf("shutdown during backoff")
	case <-r.deliveryContext().Done():
		timer.Stop()
		return r.deliveryContext().Err()
	case <-r.terminalWakeC:
		timer.Stop()
		return nil
	}
}

func retryJitter(delay time.Duration) time.Duration {
	maxJitter := int64(delay) / 2
	if maxJitter <= 0 {
		return 0
	}

	n, err := cryptorand.Int(cryptorand.Reader, big.NewInt(maxJitter))
	if err != nil {
		slog.Warn("messagereport: retry jitter unavailable", "err", err)
		return 0
	}

	return time.Duration(n.Int64())
}

func (r *Reporter) nextRetryDelay(delay time.Duration) time.Duration {
	return time.Duration(math.Min(float64(delay*2), float64(r.cfg.RetryMax)))
}

func isPayloadSizeError(responseBody string) bool {
	body := strings.ToLower(responseBody)
	return strings.Contains(body, "payload exceeds") ||
		strings.Contains(body, "individual message content exceeds") ||
		strings.Contains(body, "byte limit")
}

func isSessionMismatchError(responseBody string) bool {
	return strings.Contains(responseBody, "Session mismatch")
}

type sessionMessageLimitError struct {
	responseBody string
}

func (e sessionMessageLimitError) Error() string {
	return "session message limit reached"
}

// rowRejectedError is the control plane refusing one row in every form it was
// sent; only that row is lost.
type rowRejectedError struct {
	statusCode   int
	responseBody string
}

func (e rowRejectedError) Error() string {
	return fmt.Sprintf("row rejected status=%d body=%s", e.statusCode, e.responseBody)
}

// sessionClosedError is the control plane refusing every message of the row's
// session; see sessionClosure.
type sessionClosedError struct {
	reason string
}

func (e sessionClosedError) Error() string {
	return "session closed: " + e.reason
}

type terminalPersistenceError struct {
	statusCode   int
	responseBody string
}

func (e terminalPersistenceError) Error() string {
	return fmt.Sprintf("terminal persistence error status=%d body=%s", e.statusCode, e.responseBody)
}

func (r *Reporter) contextUntilStop() (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(r.deliveryContext())
	if r.stopCtx == nil {
		return ctx, cancel
	}
	stop := context.AfterFunc(r.stopCtx, cancel)
	return ctx, func() { stop(); cancel() }
}

func (r *Reporter) deliveryContext() context.Context {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.flushCtx != nil {
		return r.flushCtx
	}
	return context.Background()
}

// controlPlaneAnswer is one /messages answer: its status, its body (bounded by
// ResponseMaxBytes and trimmed), and whether SAM itself refused the request
// (callbackresponse.ReadAnswer).
// controlPlaneAnswer is one answer from the control plane. body is cut to
// ResponseMaxBytes for diagnostics; sessionMismatch and payloadTooLarge are read
// from the whole bounded answer, so the diagnostics limit cannot change routing.
type controlPlaneAnswer struct {
	status          int
	body            string
	samRefusal      bool
	sessionMismatch bool
	payloadTooLarge bool
}

func (r *Reporter) doPost(url, token string, body []byte) (controlPlaneAnswer, error) {
	return r.doPostWithContext(r.deliveryContext(), url, token, body)
}

func (r *Reporter) doPostWithContext(ctx context.Context, url, token string, body []byte) (controlPlaneAnswer, error) {
	if r.nodeDeliveryPaused() {
		return controlPlaneAnswer{}, errNodeCallbacksPaused
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return controlPlaneAnswer{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	if r.outboxIncarnation != "" {
		req.Header.Set(outboxIncarnationHeader, r.outboxIncarnation)
	}

	resp, err := r.client.Do(req)
	if err != nil {
		return controlPlaneAnswer{}, err
	}
	defer resp.Body.Close()
	return r.readAnswer(resp), nil
}

// samAnswerReadMaxBytes bounds how much of an answer is read to decide whether
// it is SAM's refusal. It is independent of ResponseMaxBytes, which only limits
// what is kept for diagnostics, so a small diagnostics limit cannot hide SAM's
// refusal.
const samAnswerReadMaxBytes = 16 * 1024

// readAnswer reads at most samAnswerReadMaxBytes of the body and keeps at most
// ResponseMaxBytes of it for diagnostics. A body longer than the read limit is
// never taken as SAM's refusal, so a SAM-shaped prefix of a longer page cannot
// drop rows.
func (r *Reporter) readAnswer(resp *http.Response) controlPlaneAnswer {
	limit := DefaultResponseMaxBytes
	if r != nil && r.cfg.ResponseMaxBytes > 0 {
		limit = r.cfg.ResponseMaxBytes
	}
	answer, err := callbackresponse.ReadAnswer(resp, samAnswerReadMaxBytes)
	if err != nil {
		return controlPlaneAnswer{status: resp.StatusCode, body: fmt.Sprintf("<read error: %v>", err)}
	}
	full := string(answer.Body)
	body := answer.Body
	if len(body) > limit {
		body = body[:limit]
	}
	return controlPlaneAnswer{
		status:          resp.StatusCode,
		body:            strings.TrimSpace(string(body)),
		samRefusal:      answer.SAMRefusal,
		sessionMismatch: isSessionMismatchError(full),
		payloadTooLarge: isPayloadSizeError(full),
	}
}
