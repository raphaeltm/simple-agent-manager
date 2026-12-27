package server

// SAM MCP token renewal before the hard lifetime.
//
// A SAM MCP token slides its idle TTL on use but stops at a hard lifetime (24 hours by
// default), so an agent session awake longer than that used to lose its SAM tools. After
// each successful node heartbeat this pass asks the control plane, for every agent
// session with a SAM MCP server, whether its token is close enough to that stop to renew
// (POST /api/workspaces/:id/mcp-token/renew, apps/api/src/services/mcp-token-renewal.ts).
// The request carries the workspace callback token, this node's token and the MCP token;
// the coding agent holds only the last, so it cannot renew its own access.
//
// A renewed token is installed like a rotated one (installRotatedSessionMcpServers): the
// session's MCP list is replaced, persisted and handed to its live SessionHost. A running
// agent process keeps the token it started with, so the host's agent is then restarted in
// place, but only while the session is idle
// (acp.SessionHost.RestartIdleAgentProcessForCredentialRenewal): never in the middle of a
// turn. The renewed token keeps working until its own hard lifetime, so the agent can
// wait for the turn to end; the control plane renews well before the stop
// (operations.mcpTokenRenewalLeadSeconds, 6 hours by default). A failed renewal leaves
// the old token in place.
//
// Two hard stops are recorded, once per token, as warnings with source
// samMcpTokenRenewalReportSource (stored by the control plane in platform_errors):
//   - reason "renewed_never_idle": a renewed token was installed, but the session was never
//     idle before the previous token's hard lifetime passed, so its agent lost SAM tools;
//   - reason "renewal_unavailable_lifetime_passed": the control plane answers that renewal
//     is unavailable on this runtime (Instant, MCP_TOKEN_RENEWAL_UNAVAILABLE) and the
//     session's agent was still running when the token's hard lifetime passed (it stayed
//     awake past the lifetime without a sleep). Lifting that refusal is tracked by idea
//     01MAVHBM66HWR2MZ2EZGP0MKH1.

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	neturl "net/url"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
)

const (
	// mcpTokenRenewalResponseMaxBytes bounds how much of a renewal response is read.
	mcpTokenRenewalResponseMaxBytes = 16 * 1024
	// mcpTokenRenewalUnavailableCode is the control plane's designed refusal for a
	// runtime that does not renew (Instant). It is not a credential error.
	mcpTokenRenewalUnavailableCode = "MCP_TOKEN_RENEWAL_UNAVAILABLE"
	// samMcpTokenRenewalReportSource labels the recorded hard stops.
	samMcpTokenRenewalReportSource = "sam-mcp-token-renewal"
)

// samMcpTokenRenewal is the renewal bookkeeping on Server.
type samMcpTokenRenewal struct {
	running sync.Mutex // one pass at a time (TryLock from the heartbeat)
	mu      sync.Mutex
	state   map[string]samMcpTokenRenewalState      // keyed by workspaceID + ":" + sessionID
	now     func() time.Time                        // test clock; nil means time.Now
	hostFor func(key string) samMcpTokenRenewalHost // test seam; nil means s.sessionHosts
}

// samMcpTokenRenewalHost is what the pass needs from a session's live SessionHost.
type samMcpTokenRenewalHost interface {
	RestartIdleAgentProcessForCredentialRenewal() acp.IdleCredentialRestartOutcome
	SecretExecutionContext() (containerID, user, workDir string, active bool)
}

// samMcpTokenRenewalState describes the session's installed SAM MCP token. When that
// token changes (renewal, rotation or a new registration), the state no longer applies.
type samMcpTokenRenewalState struct {
	token       string
	nextAttempt time.Time
	failures    int
	// refused: the control plane refused this token; never present it again.
	refused bool
	// unavailable: renewal is unavailable on this runtime (Instant).
	unavailable bool
	// expiresAt: the hard lifetime of the token the running agent may still be using.
	expiresAt time.Time
	// restartPending: this token was renewed and installed, but the running agent
	// process started with the previous token and has not been restarted yet.
	restartPending bool
	// reported: this token's hard stop has been recorded.
	reported bool
}

type samMcpTokenRenewalCandidate struct {
	workspaceID   string
	sessionID     string
	callbackToken string
	entries       []acp.McpServerEntry
	index         int
}

func (c samMcpTokenRenewalCandidate) key() string   { return c.workspaceID + ":" + c.sessionID }
func (c samMcpTokenRenewalCandidate) token() string { return c.entries[c.index].Token }

type samMcpTokenRenewalOutcome int

const (
	samMcpTokenRenewed samMcpTokenRenewalOutcome = iota
	samMcpTokenRenewalNotDue
	samMcpTokenRenewalUnavailable
	samMcpTokenRenewalRefused
	samMcpTokenRenewalTransientFailure
)

type samMcpTokenRenewalAnswer struct {
	outcome           samMcpTokenRenewalOutcome
	token             string
	expiresAt         time.Time
	previousExpiresAt time.Time
	nextCheck         time.Duration
	detail            string // status/code summary for logs; never a token
}

func (s *Server) samMcpTokenRenewalNow() time.Time {
	if now := s.mcpTokenRenewal.now; now != nil {
		return now()
	}
	return time.Now()
}

// renewDueSamMcpTokensOnce runs one pass unless one is already running. Called in its
// own goroutine after a successful heartbeat.
func (s *Server) renewDueSamMcpTokensOnce() {
	if !s.mcpTokenRenewal.running.TryLock() {
		return
	}
	defer s.mcpTokenRenewal.running.Unlock()
	s.renewDueSamMcpTokens()
}

func (s *Server) renewDueSamMcpTokens() {
	if s.controlPlaneCallbacksStopped() || s.config == nil ||
		s.config.ControlPlaneURL == "" || s.config.NodeID == "" {
		return
	}
	nodeToken := strings.TrimSpace(s.getCallbackToken())
	if nodeToken == "" {
		return
	}
	candidates := s.samMcpTokenRenewalCandidates()
	s.forgetStaleSamMcpTokenRenewals(candidates)
	for _, candidate := range candidates {
		s.processSamMcpTokenRenewal(candidate, nodeToken)
	}
}

// samMcpTokenRenewalCandidates lists every session with a SAM MCP token, for every
// workspace that holds a callback token, sorted for a stable order.
func (s *Server) samMcpTokenRenewalCandidates() []samMcpTokenRenewalCandidate {
	s.workspaceMu.RLock()
	callbackTokens := make(map[string]string, len(s.workspaces))
	for id, runtime := range s.workspaces {
		if token := strings.TrimSpace(runtime.CallbackToken); token != "" {
			callbackTokens[id] = token
		}
	}
	s.workspaceMu.RUnlock()

	var candidates []samMcpTokenRenewalCandidate
	for workspaceID, callbackToken := range callbackTokens {
		for sessionID, entries := range s.workspaceSessionMcpServers(workspaceID) {
			index := samMcpServerIndex(entries)
			if index < 0 {
				continue
			}
			candidates = append(candidates, samMcpTokenRenewalCandidate{
				workspaceID:   workspaceID,
				sessionID:     sessionID,
				callbackToken: callbackToken,
				entries:       entries,
				index:         index,
			})
		}
	}
	sort.Slice(candidates, func(i, j int) bool { return candidates[i].key() < candidates[j].key() })
	return candidates
}

// forgetStaleSamMcpTokenRenewals drops state for sessions that are gone.
func (s *Server) forgetStaleSamMcpTokenRenewals(candidates []samMcpTokenRenewalCandidate) {
	live := make(map[string]bool, len(candidates))
	for _, candidate := range candidates {
		live[candidate.key()] = true
	}
	s.mcpTokenRenewal.mu.Lock()
	defer s.mcpTokenRenewal.mu.Unlock()
	for key := range s.mcpTokenRenewal.state {
		if !live[key] {
			delete(s.mcpTokenRenewal.state, key)
		}
	}
}

func (s *Server) samMcpTokenRenewalState(candidate samMcpTokenRenewalCandidate) samMcpTokenRenewalState {
	s.mcpTokenRenewal.mu.Lock()
	defer s.mcpTokenRenewal.mu.Unlock()
	state := s.mcpTokenRenewal.state[candidate.key()]
	if state.token != candidate.token() {
		return samMcpTokenRenewalState{token: candidate.token()}
	}
	return state
}

func (s *Server) setSamMcpTokenRenewalState(key string, state samMcpTokenRenewalState) {
	s.mcpTokenRenewal.mu.Lock()
	defer s.mcpTokenRenewal.mu.Unlock()
	if s.mcpTokenRenewal.state == nil {
		s.mcpTokenRenewal.state = make(map[string]samMcpTokenRenewalState)
	}
	s.mcpTokenRenewal.state[key] = state
}

func (s *Server) processSamMcpTokenRenewal(candidate samMcpTokenRenewalCandidate, nodeToken string) {
	now := s.samMcpTokenRenewalNow()
	state := s.samMcpTokenRenewalState(candidate)
	defer func() { s.setSamMcpTokenRenewalState(candidate.key(), state) }()

	if state.restartPending {
		s.restartIdleAgentForRenewedToken(candidate, &state, now)
	}
	if state.unavailable {
		if !state.reported && !state.expiresAt.IsZero() && !now.Before(state.expiresAt) &&
			s.sessionAgentRunning(candidate) {
			state.reported = true
			s.reportSamMcpTokenHardStop(candidate, "renewal_unavailable_lifetime_passed", state.expiresAt)
		}
		return
	}
	if state.refused || now.Before(state.nextAttempt) {
		return
	}

	answer := s.requestSamMcpTokenRenewal(candidate, nodeToken)
	switch answer.outcome {
	case samMcpTokenRenewalNotDue:
		state.failures = 0
		if !state.restartPending {
			// Until the restart, the running agent still holds the previous token, whose
			// lifetime is the one that matters.
			state.expiresAt = answer.expiresAt
		}
		state.nextAttempt = now.Add(s.samMcpTokenNextCheck(answer.nextCheck))
	case samMcpTokenRenewed:
		previous := candidate.token()
		entries := append([]acp.McpServerEntry(nil), candidate.entries...)
		entries[candidate.index].Token = answer.token
		if !s.installRotatedSessionMcpServers(candidate.workspaceID, candidate.sessionID, previous, entries) {
			// The session's MCP servers changed meanwhile; the next pass starts over.
			return
		}
		slog.Info("Renewed SAM MCP token; the agent picks it up when the session is idle",
			"workspace", candidate.workspaceID, "session", candidate.sessionID,
			"expiresAt", answer.expiresAt.UTC().Format(time.RFC3339))
		candidate.entries = entries
		state = samMcpTokenRenewalState{
			token:          answer.token,
			expiresAt:      answer.previousExpiresAt,
			restartPending: true,
			nextAttempt:    now.Add(s.samMcpTokenNextCheck(answer.nextCheck)),
		}
		s.restartIdleAgentForRenewedToken(candidate, &state, now)
	case samMcpTokenRenewalUnavailable:
		// Designed answer, not an error: no retry loop for this token, the session
		// carries on, and the hard stop is recorded if the agent outlives it.
		state.unavailable = true
		state.expiresAt = answer.expiresAt
		slog.Info("SAM MCP token renewal is not available on this runtime",
			"workspace", candidate.workspaceID, "session", candidate.sessionID)
	case samMcpTokenRenewalRefused:
		state.refused = true
		slog.Warn("Control plane refused SAM MCP token renewal",
			"workspace", candidate.workspaceID, "session", candidate.sessionID, "detail", answer.detail)
	default:
		state.failures++
		state.nextAttempt = now.Add(s.samMcpTokenRetryDelay(state.failures))
		slog.Warn("SAM MCP token renewal failed; will retry",
			"workspace", candidate.workspaceID, "session", candidate.sessionID,
			"failures", state.failures, "detail", answer.detail)
	}
}

// restartIdleAgentForRenewedToken restarts the session's agent process if it is idle,
// and records the hard stop once if the previous token's lifetime passed first.
func (s *Server) restartIdleAgentForRenewedToken(candidate samMcpTokenRenewalCandidate, state *samMcpTokenRenewalState, now time.Time) {
	host := s.samMcpTokenRenewalHost(candidate.key())
	if host == nil {
		state.restartPending = false // no live host: its next start reads the new token
		return
	}
	switch host.RestartIdleAgentProcessForCredentialRenewal() {
	case acp.IdleCredentialRestartRestarted, acp.IdleCredentialRestartNoProcess:
		state.restartPending = false
	case acp.IdleCredentialRestartBusy:
		if !state.reported && !state.expiresAt.IsZero() && !now.Before(state.expiresAt) {
			state.reported = true
			s.reportSamMcpTokenHardStop(candidate, "renewed_never_idle", state.expiresAt)
		}
	}
}

func (s *Server) samMcpTokenRenewalHost(key string) samMcpTokenRenewalHost {
	if lookup := s.mcpTokenRenewal.hostFor; lookup != nil {
		return lookup(key)
	}
	s.sessionHostMu.Lock()
	host := s.sessionHosts[key]
	s.sessionHostMu.Unlock()
	if host == nil {
		return nil // not a typed nil inside the interface
	}
	return host
}

// sessionAgentRunning reports whether the session's live host has an agent process.
func (s *Server) sessionAgentRunning(candidate samMcpTokenRenewalCandidate) bool {
	host := s.samMcpTokenRenewalHost(candidate.key())
	if host == nil {
		return false
	}
	_, _, _, active := host.SecretExecutionContext()
	return active
}

// reportSamMcpTokenHardStop records, below error level, that a session's agent outlived
// its SAM MCP token. Logs and the report never contain the token.
func (s *Server) reportSamMcpTokenHardStop(candidate samMcpTokenRenewalCandidate, reason string, expiresAt time.Time) {
	slog.Warn("SAM MCP token reached its hard lifetime while the session's agent was running",
		"workspace", candidate.workspaceID, "session", candidate.sessionID, "reason", reason)
	if s.errorReporter == nil {
		return
	}
	s.errorReporter.ReportWarn(
		"SAM MCP token reached its hard lifetime while the session's agent was running",
		samMcpTokenRenewalReportSource,
		candidate.workspaceID,
		map[string]interface{}{
			"reason":    reason,
			"sessionId": candidate.sessionID,
			"expiresAt": expiresAt.UTC().Format(time.RFC3339),
		},
	)
}

func (s *Server) samMcpTokenNextCheck(hint time.Duration) time.Duration {
	maxDelay := positiveDurationOrDefault(s.config.McpTokenRenewalMaxRetryDelay, config.DefaultMcpTokenRenewalMaxRetryDelay)
	if hint <= 0 || hint > maxDelay {
		return maxDelay
	}
	return hint
}

func (s *Server) samMcpTokenRetryDelay(failures int) time.Duration {
	delay := positiveDurationOrDefault(s.config.McpTokenRenewalRetryDelay, config.DefaultMcpTokenRenewalRetryDelay)
	maxDelay := positiveDurationOrDefault(s.config.McpTokenRenewalMaxRetryDelay, config.DefaultMcpTokenRenewalMaxRetryDelay)
	for i := 1; i < failures && delay < maxDelay; i++ {
		delay *= 2
	}
	if delay > maxDelay {
		return maxDelay
	}
	return delay
}

// requestSamMcpTokenRenewal performs one renewal request.
func (s *Server) requestSamMcpTokenRenewal(candidate samMcpTokenRenewalCandidate, nodeToken string) samMcpTokenRenewalAnswer {
	endpoint := strings.TrimRight(s.config.ControlPlaneURL, "/") +
		"/api/workspaces/" + neturl.PathEscape(candidate.workspaceID) + "/mcp-token/renew"
	body, err := json.Marshal(map[string]string{
		"mcpToken":  candidate.token(),
		"nodeId":    s.config.NodeID,
		"nodeToken": nodeToken,
	})
	if err != nil {
		return samMcpTokenRenewalAnswer{outcome: samMcpTokenRenewalTransientFailure, detail: "marshal request: " + err.Error()}
	}
	timeout := positiveDurationOrDefault(s.config.McpTokenRenewalTimeout, config.DefaultMcpTokenRenewalTimeout)
	// Its own context, never a request's (rule 71): this runs from the heartbeat goroutine.
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return samMcpTokenRenewalAnswer{outcome: samMcpTokenRenewalTransientFailure, detail: "build request: " + err.Error()}
	}
	req.Header.Set("Authorization", "Bearer "+candidate.callbackToken)
	req.Header.Set("Content-Type", "application/json")

	resp, err := s.controlPlaneHTTPClient(timeout).Do(req)
	if err != nil {
		return samMcpTokenRenewalAnswer{outcome: samMcpTokenRenewalTransientFailure, detail: "request failed: " + err.Error()}
	}
	defer resp.Body.Close()
	payload, _ := io.ReadAll(io.LimitReader(resp.Body, mcpTokenRenewalResponseMaxBytes))
	return parseSamMcpTokenRenewalResponse(resp.StatusCode, resp.Status, payload)
}

func parseSamMcpTokenRenewalResponse(status int, statusText string, payload []byte) samMcpTokenRenewalAnswer {
	var parsed struct {
		Renewed           *bool   `json:"renewed"`
		Token             string  `json:"token"`
		ExpiresAt         string  `json:"expiresAt"`
		PreviousExpiresAt string  `json:"previousExpiresAt"`
		NextCheckSeconds  float64 `json:"nextCheckSeconds"`
		Error             string  `json:"error"`
		Details           struct {
			ExpiresAt string `json:"expiresAt"`
		} `json:"details"`
	}
	parseErr := json.Unmarshal(payload, &parsed)
	answer := samMcpTokenRenewalAnswer{detail: "status " + statusText}
	if parsed.Error != "" {
		answer.detail += " " + parsed.Error
	}
	parseTime := func(value string) time.Time {
		t, err := time.Parse(time.RFC3339Nano, value)
		if err != nil {
			return time.Time{}
		}
		return t
	}
	answer.token = strings.TrimSpace(parsed.Token)
	answer.expiresAt = parseTime(parsed.ExpiresAt)
	answer.previousExpiresAt = parseTime(parsed.PreviousExpiresAt)
	answer.nextCheck = time.Duration(parsed.NextCheckSeconds * float64(time.Second))

	switch {
	case status == http.StatusOK && parseErr == nil && parsed.Renewed != nil && *parsed.Renewed &&
		answer.token != "" && !answer.previousExpiresAt.IsZero():
		answer.outcome = samMcpTokenRenewed
	case status == http.StatusOK && parseErr == nil && parsed.Renewed != nil && !*parsed.Renewed:
		answer.outcome = samMcpTokenRenewalNotDue
	case status == http.StatusOK:
		answer.outcome = samMcpTokenRenewalTransientFailure // malformed success body
	case status == http.StatusForbidden && parsed.Error == mcpTokenRenewalUnavailableCode:
		answer.outcome = samMcpTokenRenewalUnavailable
		answer.expiresAt = parseTime(parsed.Details.ExpiresAt)
	case parsed.Error == renewalNodeCallbackUnauthorized || parsed.Error == renewalNodeCallbackForbidden:
		// The node token refreshes through the heartbeat; it says nothing about this token.
		answer.outcome = samMcpTokenRenewalTransientFailure
	case status == http.StatusUnauthorized:
		// The workspace callback token was not accepted (for example it lapsed before the
		// callback-token pass renewed it). That says nothing about the MCP token: retry.
		answer.outcome = samMcpTokenRenewalTransientFailure
	case status == http.StatusTooManyRequests || status == http.StatusRequestTimeout || status >= 500:
		answer.outcome = samMcpTokenRenewalTransientFailure
	case status >= 400:
		// 403/404/410: the token does not belong here, has passed its lifetime or was
		// retired, or the workspace is gone. Presenting it again cannot succeed.
		answer.outcome = samMcpTokenRenewalRefused
	default:
		answer.outcome = samMcpTokenRenewalTransientFailure
	}
	return answer
}
