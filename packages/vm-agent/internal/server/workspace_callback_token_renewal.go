package server

// Workspace callback token renewal and propagation.
//
// The control plane mints each workspace a workspace-scoped callback token
// (CALLBACK_TOKEN_EXPIRY_MS, default 24h) when it creates or restores the
// workspace. Every workspace callback authenticates with it: messages, snapshot
// prepare/progress/complete/failure, git-token, runtime-assets, task status,
// ACP activity/usage/interactions and more. A workspace awake longer than the
// lifetime used to fail all of them with 401.
//
// Two paths keep runtime.CallbackToken fresh, and every change is persisted and
// then propagated to the consumers that copied it (message reporter, SessionHosts):
//
//  1. Renewal. After each successful node heartbeat, every token past
//     WorkspaceCallbackTokenRefreshRatio of its lifetime is renewed through
//     POST /api/workspaces/:id/callback-token/renew, presenting the current
//     workspace token AND this node's token. The control plane renews only for
//     the node it binds the workspace to, and never renews an expired token.
//  2. Control-plane delivery. Requests the control plane sends over the
//     node-management channel (create, restore, and VM hibernate) carry a fresh
//     token; upsertWorkspaceRuntime adopts it (adoptWorkspaceCallbackTokenLocked).

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	neturl "net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/workspace/vm-agent/internal/callbackresponse"
	"github.com/workspace/vm-agent/internal/messagereport"
)

// renewalResponseMaxBytes bounds how much of a renewal response is read.
const renewalResponseMaxBytes = 16 * 1024

var errMessagePersistencePaused = errors.New(
	"chat message persistence paused: the control plane rejected the workspace callback token and no replacement arrived")

// Node-credential error codes from the control plane. The node token refreshes
// through the heartbeat, so these are retried; they say nothing about the
// workspace token (apps/api/src/services/workspace-callback-token-renewal.ts).
const (
	renewalNodeCallbackUnauthorized = "NODE_CALLBACK_UNAUTHORIZED"
	renewalNodeCallbackForbidden    = "NODE_CALLBACK_FORBIDDEN"
)

// workspaceTokenRenewal is the renewal bookkeeping on Server.
type workspaceTokenRenewal struct {
	running sync.Mutex // one renewal pass at a time (TryLock from the heartbeat)
	mu      sync.Mutex
	state   map[string]workspaceTokenRenewalState // keyed by workspace ID
	now     func() time.Time                      // test clock; nil means time.Now
}

// workspaceTokenRenewalState is keyed to the token it describes: when the
// workspace's token changes (renewal or control-plane delivery) the state no
// longer applies, so a new token is never blocked by an old token's latch or
// backoff.
type workspaceTokenRenewalState struct {
	token       string
	rejected    bool      // the control plane refused this token; never present it again
	nextAttempt time.Time // earliest next attempt after a transient failure
	failures    int       // consecutive transient failures, for backoff
}

type workspaceTokenRenewalCandidate struct {
	workspaceID string
	token       string
}

type workspaceTokenRenewalOutcome int

const (
	renewalSucceeded workspaceTokenRenewalOutcome = iota
	renewalNotDue
	renewalRejected
	renewalTransientFailure
)

func (s *Server) workspaceTokenRenewalNow() time.Time {
	if now := s.tokenRenewal.now; now != nil {
		return now()
	}
	return time.Now()
}

// renewDueWorkspaceCallbackTokensOnce runs one renewal pass unless one is
// already running. Called in its own goroutine after a successful heartbeat.
func (s *Server) renewDueWorkspaceCallbackTokensOnce() {
	if !s.tokenRenewal.running.TryLock() {
		return
	}
	defer s.tokenRenewal.running.Unlock()
	s.renewDueWorkspaceCallbackTokens()
}

func (s *Server) renewDueWorkspaceCallbackTokens() {
	if s.controlPlaneCallbacksStopped() || s.config == nil ||
		s.config.ControlPlaneURL == "" || s.config.NodeID == "" {
		return
	}
	nodeToken := strings.TrimSpace(s.getCallbackToken())
	if nodeToken == "" {
		return
	}
	for _, candidate := range s.dueWorkspaceCallbackTokenRenewals(s.workspaceTokenRenewalNow()) {
		s.renewWorkspaceCallbackToken(candidate, nodeToken)
	}
}

// dueWorkspaceCallbackTokenRenewals lists workspaces whose current token is due:
// past the refresh ratio, not refused by the control plane, and not backing off.
// An expired token is still offered once; the control plane, not this clock,
// decides it is expired, so agent clock skew cannot strand a valid token.
func (s *Server) dueWorkspaceCallbackTokenRenewals(now time.Time) []workspaceTokenRenewalCandidate {
	s.workspaceMu.RLock()
	tokens := make(map[string]string, len(s.workspaces))
	for id, runtime := range s.workspaces {
		if token := strings.TrimSpace(runtime.CallbackToken); token != "" {
			tokens[id] = token
		}
	}
	s.workspaceMu.RUnlock()

	ratio := s.config.WorkspaceCallbackTokenRefreshRatio
	s.tokenRenewal.mu.Lock()
	defer s.tokenRenewal.mu.Unlock()
	if s.tokenRenewal.state == nil {
		s.tokenRenewal.state = make(map[string]workspaceTokenRenewalState)
	}
	for id, state := range s.tokenRenewal.state {
		if tokens[id] != state.token {
			delete(s.tokenRenewal.state, id) // workspace gone or token replaced
		}
	}
	due := make([]workspaceTokenRenewalCandidate, 0, len(tokens))
	for id, token := range tokens {
		state := s.tokenRenewal.state[id]
		if state.rejected || now.Before(state.nextAttempt) {
			continue
		}
		if callbackTokenRenewalDue(token, now, ratio) {
			due = append(due, workspaceTokenRenewalCandidate{workspaceID: id, token: token})
		}
	}
	sort.Slice(due, func(i, j int) bool { return due[i].workspaceID < due[j].workspaceID })
	return due
}

// callbackTokenRenewalDue reports whether now is at least ratio of the way
// through the token's iat→exp lifetime. A token whose claims cannot be read is
// offered once so the control plane can classify it.
func callbackTokenRenewalDue(token string, now time.Time, ratio float64) bool {
	issuedAt, expiresAt, ok := callbackTokenLifetime(token)
	if !ok {
		return true
	}
	lifetime := expiresAt.Sub(issuedAt)
	return !now.Before(issuedAt.Add(time.Duration(float64(lifetime) * ratio)))
}

// callbackTokenRenewalDueAt is when token falls due for renewal, for logs; empty if unreadable.
func callbackTokenRenewalDueAt(token string, ratio float64) string {
	issuedAt, expiresAt, ok := callbackTokenLifetime(token)
	if !ok {
		return ""
	}
	return issuedAt.Add(time.Duration(float64(expiresAt.Sub(issuedAt)) * ratio)).UTC().Format(time.RFC3339)
}

// callbackTokenClaims are the claims the agent reads from a workspace callback
// token it holds or is offered.
type callbackTokenClaims struct {
	Workspace string  `json:"workspace"`
	Scope     string  `json:"scope"`
	Subject   string  `json:"sub"`
	IssuedAt  float64 `json:"iat"`
	ExpiresAt float64 `json:"exp"`
	// CallbackGeneration is the control plane's callback credential generation
	// ("cgen", see auth.Claims.CallbackGeneration). Not the eviction generation.
	CallbackGeneration string `json:"cgen,omitempty"`
}

// decodeCallbackTokenClaims decodes a callback token's payload and verifies
// nothing. Nothing in the agent authenticates anyone with these claims: they only
// schedule renewal and stop a token the control plane minted for another
// workspace from being installed. The control plane verifies every token it
// receives. A token that does not decode returns ok=false.
func decodeCallbackTokenClaims(token string) (claims callbackTokenClaims, ok bool) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return callbackTokenClaims{}, false
	}
	payload, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return callbackTokenClaims{}, false
	}
	if err := json.Unmarshal(payload, &claims); err != nil {
		return callbackTokenClaims{}, false
	}
	return claims, true
}

// callbackTokenNamesOtherWorkspace reports whether a token's own claims say it is
// not workspaceID's workspace token: node-scoped, or bound to another workspace
// (internal/auth/jwt.go applies the same rule to tokens it verifies). A token
// whose claims cannot be read is left for the control plane to reject.
func callbackTokenNamesOtherWorkspace(token, workspaceID string) bool {
	claims, ok := decodeCallbackTokenClaims(token)
	if !ok {
		return false
	}
	return claims.Scope == "node" || claims.Workspace != workspaceID ||
		(claims.Subject != "" && claims.Subject != workspaceID)
}

// callbackTokenLifetime reads iat/exp to schedule renewal.
func callbackTokenLifetime(token string) (issuedAt, expiresAt time.Time, ok bool) {
	claims, ok := decodeCallbackTokenClaims(token)
	if !ok || claims.IssuedAt <= 0 || claims.ExpiresAt <= claims.IssuedAt {
		return time.Time{}, time.Time{}, false
	}
	return time.Unix(int64(claims.IssuedAt), 0), time.Unix(int64(claims.ExpiresAt), 0), true
}

func (s *Server) renewWorkspaceCallbackToken(candidate workspaceTokenRenewalCandidate, nodeToken string) {
	outcome, renewed, detail := s.requestWorkspaceCallbackTokenRenewal(candidate, nodeToken)
	now := s.workspaceTokenRenewalNow()
	switch outcome {
	case renewalSucceeded:
		if s.replaceRenewedWorkspaceCallbackToken(candidate.workspaceID, candidate.token, renewed) {
			slog.Info("Workspace callback token renewed", "workspace", candidate.workspaceID,
				"nextRenewalDueAt", callbackTokenRenewalDueAt(renewed, s.config.WorkspaceCallbackTokenRefreshRatio))
		} else {
			slog.Info("Discarded renewed workspace callback token; the workspace token changed during renewal",
				"workspace", candidate.workspaceID)
		}
		s.setWorkspaceTokenRenewalState(candidate.workspaceID, workspaceTokenRenewalState{})
	case renewalNotDue:
		slog.Info("Workspace callback token renewal not due yet by the control plane's clock; will ask again",
			"workspace", candidate.workspaceID, "retryIn", s.config.WorkspaceCallbackTokenRenewalRetryMax.String())
		s.setWorkspaceTokenRenewalState(candidate.workspaceID, workspaceTokenRenewalState{
			token:       candidate.token,
			nextAttempt: now.Add(s.config.WorkspaceCallbackTokenRenewalRetryMax),
		})
	case renewalRejected:
		slog.Warn("Control plane refused workspace callback token renewal; waiting for a new token",
			"workspace", candidate.workspaceID, "detail", detail)
		s.setWorkspaceTokenRenewalState(candidate.workspaceID, workspaceTokenRenewalState{
			token:    candidate.token,
			rejected: true,
		})
	default:
		failures := s.workspaceTokenRenewalFailures(candidate.workspaceID, candidate.token) + 1
		delay := workspaceTokenRenewalBackoff(failures,
			s.config.WorkspaceCallbackTokenRenewalRetryInitial, s.config.WorkspaceCallbackTokenRenewalRetryMax)
		slog.Warn("Workspace callback token renewal failed; will retry",
			"workspace", candidate.workspaceID, "detail", detail, "retryIn", delay.String())
		s.setWorkspaceTokenRenewalState(candidate.workspaceID, workspaceTokenRenewalState{
			token:       candidate.token,
			failures:    failures,
			nextAttempt: now.Add(delay),
		})
	}
}

func workspaceTokenRenewalBackoff(failures int, initialDelay, maxDelay time.Duration) time.Duration {
	delay := initialDelay
	for i := 1; i < failures && delay < maxDelay; i++ {
		delay *= 2
	}
	if delay > maxDelay {
		return maxDelay
	}
	return delay
}

func (s *Server) workspaceTokenRenewalFailures(workspaceID, token string) int {
	s.tokenRenewal.mu.Lock()
	defer s.tokenRenewal.mu.Unlock()
	if state, ok := s.tokenRenewal.state[workspaceID]; ok && state.token == token {
		return state.failures
	}
	return 0
}

func (s *Server) setWorkspaceTokenRenewalState(workspaceID string, state workspaceTokenRenewalState) {
	s.tokenRenewal.mu.Lock()
	defer s.tokenRenewal.mu.Unlock()
	if s.tokenRenewal.state == nil {
		s.tokenRenewal.state = make(map[string]workspaceTokenRenewalState)
	}
	if state.token == "" {
		delete(s.tokenRenewal.state, workspaceID)
		return
	}
	s.tokenRenewal.state[workspaceID] = state
}

// requestWorkspaceCallbackTokenRenewal performs one renewal request. detail is a
// status/code summary for logs and never contains a token.
func (s *Server) requestWorkspaceCallbackTokenRenewal(
	candidate workspaceTokenRenewalCandidate,
	nodeToken string,
) (outcome workspaceTokenRenewalOutcome, renewed string, detail string) {
	endpoint := s.nodeControlPlaneURL() +
		"/api/workspaces/" + neturl.PathEscape(candidate.workspaceID) + "/callback-token/renew"
	body, err := json.Marshal(map[string]string{"nodeId": s.config.NodeID, "nodeToken": nodeToken})
	if err != nil {
		return renewalTransientFailure, "", "marshal request: " + err.Error()
	}
	timeout := s.config.WorkspaceCallbackTokenRenewalTimeout
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return renewalTransientFailure, "", "build request: " + err.Error()
	}
	req.Header.Set("Authorization", "Bearer "+candidate.token)
	req.Header.Set("Content-Type", "application/json")

	resp, err := s.controlPlaneHTTPClient(timeout).Do(req)
	if err != nil {
		return renewalTransientFailure, "", "request failed: " + err.Error()
	}
	defer resp.Body.Close()
	answer, readErr := callbackresponse.ReadAnswer(resp, renewalResponseMaxBytes)
	if readErr != nil {
		return renewalTransientFailure, "", "status " + resp.Status + ": read response: " + readErr.Error()
	}

	var parsed struct {
		Renewed bool   `json:"renewed"`
		Token   string `json:"token"`
		Error   string `json:"error"`
	}
	parseErr := json.Unmarshal(answer.Body, &parsed)
	nodeCredentialRefused := isRenewalNodeCredentialRefusal(resp.StatusCode, parsed.Error)
	detail = "status " + resp.Status
	switch {
	case answer.SAMRefusal || nodeCredentialRefused:
		detail += " " + parsed.Error
	case resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode != http.StatusTooManyRequests:
		// Never log the body: an intermediary's page may reflect request data.
		detail += " (answer not recognised as SAM's)"
	}
	outcome = classifyWorkspaceTokenRenewal(resp.StatusCode, parsed.Renewed, parsed.Token, answer.SAMRefusal, parseErr)
	renewed = strings.TrimSpace(parsed.Token)
	if outcome == renewalSucceeded && callbackTokenNamesOtherWorkspace(renewed, candidate.workspaceID) {
		return renewalTransientFailure, "", detail + " (renewed token is not this workspace's token)"
	}
	return outcome, renewed, detail
}

// isRenewalNodeCredentialRefusal reports the renewal route's own refusal of the
// node credential (NODE_CALLBACK_UNAUTHORIZED/FORBIDDEN), so the log names it.
// It is not a verdict on the workspace token: those codes are outside the set
// ReadAnswer recognises as a refusal, so renewal retries them.
func isRenewalNodeCredentialRefusal(status int, errorCode string) bool {
	return (status == http.StatusUnauthorized && errorCode == renewalNodeCallbackUnauthorized) ||
		(status == http.StatusForbidden && errorCode == renewalNodeCallbackForbidden)
}

// classifyWorkspaceTokenRenewal maps one renewal answer to an outcome. samRefusal
// is callbackresponse.ReadAnswer's verdict that SAM itself refused the request;
// a 4xx without it came from something in front of SAM and is retried.
func classifyWorkspaceTokenRenewal(
	status int,
	renewed bool,
	token string,
	samRefusal bool,
	parseErr error,
) workspaceTokenRenewalOutcome {
	switch {
	case status == http.StatusOK && parseErr == nil && renewed && strings.TrimSpace(token) != "":
		return renewalSucceeded
	case status == http.StatusOK && parseErr == nil && !renewed:
		return renewalNotDue
	case status == http.StatusOK:
		return renewalTransientFailure // malformed success body
	case status == http.StatusTooManyRequests || status >= 500:
		return renewalTransientFailure
	case status >= 400 && samRefusal:
		// SAM refused: the workspace token was refused, the workspace is gone or
		// no longer bound to this node, or the request can never succeed. Stop
		// presenting this token (rule 54.13); a new token resets the latch.
		return renewalRejected
	default:
		// Includes a 4xx that is not SAM's answer (an edge challenge page, an
		// unrelated JSON error, an empty 401): retry with back-off.
		return renewalTransientFailure
	}
}

// replaceRenewedWorkspaceCallbackToken installs a renewed token only if the
// runtime still holds the token that was renewed. A token delivered by the
// control plane while the renewal was in flight is at least as fresh and wins.
// The token is persisted before any consumer sees it, so a restart can never
// resume with an older token than a consumer has already used.
func (s *Server) replaceRenewedWorkspaceCallbackToken(workspaceID, renewedFrom, renewed string) bool {
	renewed = strings.TrimSpace(renewed)
	s.workspaceMu.Lock()
	runtime, ok := s.workspaces[workspaceID]
	if !ok || renewed == "" || strings.TrimSpace(runtime.CallbackToken) != renewedFrom {
		s.workspaceMu.Unlock()
		return false
	}
	runtime.CallbackToken = renewed
	runtime.UpdatedAt = nowUTC()
	if runtime.Repository != "" && !runtime.MetadataUnavailable {
		s.persistWorkspaceMetadata(runtime)
	}
	s.workspaceMu.Unlock()
	s.propagateWorkspaceCallbackToken(workspaceID, renewed)
	return true
}

// adoptWorkspaceCallbackTokenLocked installs a token delivered for an existing
// workspace (create, restore, hibernate) unless its claims name another
// workspace, or it would replace the current token with one that expires
// earlier, so a reordered or late delivery never rolls a workspace back to an
// older credential. Caller holds workspaceMu and must persist and then
// propagate when it returns true.
func adoptWorkspaceCallbackTokenLocked(runtime *WorkspaceRuntime, delivered string) bool {
	delivered = strings.TrimSpace(delivered)
	current := strings.TrimSpace(runtime.CallbackToken)
	if delivered == "" || delivered == current {
		return false
	}
	if callbackTokenNamesOtherWorkspace(delivered, runtime.ID) {
		slog.Warn("Ignoring delivered callback token that is not this workspace's token",
			"workspace", runtime.ID)
		return false
	}
	if current != "" {
		_, deliveredExpiry, deliveredOK := callbackTokenLifetime(delivered)
		_, currentExpiry, currentOK := callbackTokenLifetime(current)
		if deliveredOK && currentOK && deliveredExpiry.Before(currentExpiry) {
			slog.Info("Ignoring delivered workspace callback token that expires before the current one",
				"workspace", runtime.ID)
			return false
		}
	}
	runtime.CallbackToken = delivered
	return true
}

// propagateWorkspaceCallbackToken hands a changed workspace token to every
// consumer that copied the previous one. The message reporter resumes held
// messages (messagereport/credential.go); SessionHosts use it for every later
// control-plane call. Hosts are found under sessionHostMu, which host creation
// also holds while it reads the token, so a host is either created with the new
// token or updated here. Callers must not hold workspaceMu, messageReportersMu
// or sessionHostMu. It may run under the workspace's lifecycle lock
// (claimWorkspaceReprovision calls it while holding workspaceLifecycleLock), so
// nothing it calls may acquire that lock: it is not reentrant and would deadlock.
func (s *Server) propagateWorkspaceCallbackToken(workspaceID, token string) {
	if strings.TrimSpace(token) == "" {
		return
	}
	s.messageReportersMu.RLock()
	reporter := s.messageReporters[workspaceID]
	s.messageReportersMu.RUnlock()
	reporter.SetToken(token)

	prefix := workspaceID + ":"
	s.sessionHostMu.Lock()
	for key, host := range s.sessionHosts {
		if strings.HasPrefix(key, prefix) && host != nil {
			host.SetCallbackToken(token)
		}
	}
	s.sessionHostMu.Unlock()
	go s.handOverWorkspaceTokensToMachineOnce()
}

// reportMessagePersistencePaused surfaces a message reporter that has held chat
// messages for longer than MSG_AUTH_RENEWAL_WAIT because the control plane keeps
// rejecting the workspace token. The error reporter authenticates with the node
// token, so the report gets through while the workspace token is unusable.
func (s *Server) reportMessagePersistencePaused(info messagereport.AuthRenewalWaitExceeded) {
	if s == nil || s.errorReporter == nil {
		return
	}
	s.errorReporter.ReportError(errMessagePersistencePaused, "messagereport.credential_wait", info.WorkspaceID,
		map[string]interface{}{
			"sessionId":        info.SessionID,
			"heldMessages":     info.HeldMessages,
			"pausedForSeconds": int64(info.PausedFor / time.Second),
		})
}
