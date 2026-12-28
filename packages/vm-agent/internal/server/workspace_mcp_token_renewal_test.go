package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/errorreport"
)

const (
	mcpRenewalWorkspace = "ws-1"
	mcpRenewalSession   = "agent-1"
	mcpRenewalCallback  = "workspace-callback-token"
)

var mcpRenewalEpoch = time.Date(2026, 12, 27, 9, 0, 0, 0, time.UTC)

type mcpRenewalRequest struct {
	auth string
	body map[string]string
}

// mcpRenewalControlPlane answers the renew route from a script (the last answer
// repeats) and records the node's error reports.
type mcpRenewalControlPlane struct {
	server   *httptest.Server
	mu       sync.Mutex
	answers  []func() (int, string)
	requests []mcpRenewalRequest
	reports  []string
	// heartbeats counts node heartbeats answered.
	heartbeats int
}

func newMcpRenewalControlPlane(t *testing.T) *mcpRenewalControlPlane {
	t.Helper()
	cp := &mcpRenewalControlPlane{}
	cp.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)
		cp.mu.Lock()
		defer cp.mu.Unlock()
		switch r.URL.Path {
		case "/api/workspaces/" + mcpRenewalWorkspace + "/mcp-token/renew":
			var body map[string]string
			_ = json.Unmarshal(payload, &body)
			cp.requests = append(cp.requests, mcpRenewalRequest{auth: r.Header.Get("Authorization"), body: body})
			answer := cp.answers[0]
			if len(cp.answers) > 1 {
				cp.answers = cp.answers[1:]
			}
			status, out := answer()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_, _ = io.WriteString(w, out)
		case "/api/nodes/" + renewalTestNode + "/heartbeat":
			cp.heartbeats++
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{}`)
		case "/api/nodes/" + renewalTestNode + "/errors":
			cp.reports = append(cp.reports, string(payload))
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(cp.server.Close)
	return cp
}

func (cp *mcpRenewalControlPlane) answer(answers ...func() (int, string)) {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	cp.answers = answers
}

func (cp *mcpRenewalControlPlane) requestCount() int {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	return len(cp.requests)
}

func (cp *mcpRenewalControlPlane) reportsWith(reason string) int {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	count := 0
	for _, report := range cp.reports {
		count += strings.Count(report, reason)
	}
	return count
}

func reply(status int, body string) func() (int, string) {
	return func() (int, string) { return status, body }
}

func renewedReply(token string, previousExpiresAt time.Time) func() (int, string) {
	return reply(200, `{"renewed":true,"token":"`+token+`","expiresAt":"`+
		previousExpiresAt.Add(18*time.Hour).Format(time.RFC3339)+`","previousExpiresAt":"`+
		previousExpiresAt.Format(time.RFC3339)+`","nextCheckSeconds":3600}`)
}

func notDueReply(expiresAt time.Time, nextCheckSeconds int) func() (int, string) {
	return reply(200, `{"renewed":false,"expiresAt":"`+expiresAt.Format(time.RFC3339)+
		`","nextCheckSeconds":`+strconv.Itoa(nextCheckSeconds)+`}`)
}

// fakeRenewalHost stands in for a live SessionHost.
type fakeRenewalHost struct {
	mu       sync.Mutex
	outcome  acp.IdleCredentialRestartOutcome
	running  bool
	restarts int
	proxied  bool
}

func (h *fakeRenewalHost) AgentUsesSamToolsProxy() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.proxied
}

func (h *fakeRenewalHost) RestartIdleAgentProcessForCredentialRenewal(time.Duration) acp.IdleCredentialRestartOutcome {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.restarts++
	return h.outcome
}

func (h *fakeRenewalHost) SecretExecutionContext() (string, string, string, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return "", "", "", h.running
}

func (h *fakeRenewalHost) set(outcome acp.IdleCredentialRestartOutcome, running bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.outcome, h.running = outcome, running
}

func (h *fakeRenewalHost) restartCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.restarts
}

type mcpRenewalHarness struct {
	t     *testing.T
	s     *Server
	cp    *mcpRenewalControlPlane
	host  *fakeRenewalHost
	clock time.Time
}

func newMcpRenewalHarness(t *testing.T, token string) *mcpRenewalHarness {
	t.Helper()
	cp := newMcpRenewalControlPlane(t)
	reporter := errorreport.New(cp.server.URL, renewalTestNode, renewalTestNodeToken, errorreport.Config{
		DBPath:        filepath.Join(t.TempDir(), "error-reports.db"),
		FlushInterval: time.Hour,
	})
	reporter.Start()
	t.Cleanup(reporter.Shutdown)
	h := &mcpRenewalHarness{t: t, cp: cp, host: &fakeRenewalHost{outcome: acp.IdleCredentialRestartRestarted, running: true}, clock: mcpRenewalEpoch}
	h.s = &Server{
		config: &config.Config{
			NodeID:                       renewalTestNode,
			ControlPlaneURL:              cp.server.URL,
			CallbackToken:                renewalTestNodeToken,
			HTTPCallbackTimeout:          5 * time.Second,
			McpTokenRenewalTimeout:       5 * time.Second,
			McpTokenRenewalRetryDelay:    time.Minute,
			McpTokenRenewalMaxRetryDelay: time.Hour,
		},
		callbackToken: renewalTestNodeToken,
		errorReporter: reporter,
		sessionHosts:  map[string]*acp.SessionHost{},
		workspaces: map[string]*WorkspaceRuntime{
			mcpRenewalWorkspace: {ID: mcpRenewalWorkspace, CallbackToken: mcpRenewalCallback, Status: "running"},
		},
		sessionMcpServers: map[string][]acp.McpServerEntry{},
		done:              make(chan struct{}),
	}
	h.setToken(token)
	h.s.mcpTokenRenewal.now = func() time.Time { return h.clock }
	h.s.mcpTokenRenewal.hostFor = func(string) samMcpTokenRenewalHost { return h.host }
	return h
}

func (h *mcpRenewalHarness) setToken(token string) {
	h.s.sessionHostMu.Lock()
	defer h.s.sessionHostMu.Unlock()
	h.s.sessionMcpServers[mcpRenewalWorkspace+":"+mcpRenewalSession] = []acp.McpServerEntry{
		{URL: "https://api.example.test/mcp", Token: token, Name: acp.SamMcpServerName},
		{URL: "https://other.example.test/mcp", Token: "third-party", Name: "other"},
	}
}

func (h *mcpRenewalHarness) installedToken() string {
	h.s.sessionHostMu.Lock()
	defer h.s.sessionHostMu.Unlock()
	return h.s.sessionMcpServers[mcpRenewalWorkspace+":"+mcpRenewalSession][0].Token
}

func (h *mcpRenewalHarness) pass(advance time.Duration) {
	h.clock = h.clock.Add(advance)
	h.s.renewDueSamMcpTokensOnce()
}

// state is the pass's bookkeeping for the session. A hard stop is sent only when its
// reported flag flips, so "not reported" is read here instead of waiting for absence.
func (h *mcpRenewalHarness) state() samMcpTokenRenewalState {
	h.s.mcpTokenRenewal.mu.Lock()
	defer h.s.mcpTokenRenewal.mu.Unlock()
	return h.s.mcpTokenRenewal.state[mcpRenewalWorkspace+":"+mcpRenewalSession]
}

// A due token is renewed with the node's and workspace's credentials, installed in the
// session's MCP list (other servers untouched), and the idle agent is restarted onto it.
func TestSamMcpTokenRenewal_RenewsInstallsAndRestartsTheIdleAgent(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	previousExpiry := mcpRenewalEpoch.Add(6 * time.Hour)
	h.cp.answer(renewedReply("mcp-b", previousExpiry), notDueReply(previousExpiry.Add(18*time.Hour), 3600))

	h.pass(0)
	if h.cp.requestCount() != 1 {
		t.Fatalf("requests = %d, want 1", h.cp.requestCount())
	}
	sent := h.cp.requests[0]
	if sent.auth != "Bearer "+mcpRenewalCallback || sent.body["mcpToken"] != "mcp-a" ||
		sent.body["nodeId"] != renewalTestNode || sent.body["nodeToken"] != renewalTestNodeToken {
		t.Fatalf("request carried auth %q and body fields %v", sent.auth, len(sent.body))
	}
	if got := h.installedToken(); got != "mcp-b" {
		t.Fatalf("installed token = %q, want the renewed one", got)
	}
	if got := h.s.sessionMcpServers[mcpRenewalWorkspace+":"+mcpRenewalSession][1].Token; got != "third-party" {
		t.Fatalf("another MCP server's token changed to %q", got)
	}
	if h.host.restartCount() != 1 {
		t.Fatalf("restarts = %d, want 1", h.host.restartCount())
	}

	// The next check waits for the hint; the restart is not repeated.
	h.pass(30 * time.Minute)
	if h.cp.requestCount() != 1 || h.host.restartCount() != 1 {
		t.Fatalf("requests = %d, restarts = %d before the next check", h.cp.requestCount(), h.host.restartCount())
	}
	h.pass(31 * time.Minute)
	if h.cp.requestCount() != 2 || h.cp.requests[1].body["mcpToken"] != "mcp-b" {
		t.Fatalf("the next check did not present the renewed token (requests %d)", h.cp.requestCount())
	}
	if h.state().reported {
		t.Fatal("a hard stop was recorded for an agent that restarted in time")
	}
}

// A busy agent is never restarted mid-turn. If it is still busy when the previous
// token's lifetime passes, that is recorded once; the restart follows once it is idle.
func TestSamMcpTokenRenewal_WaitsForIdleAndRecordsANeverIdleSessionOnce(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	h.host.set(acp.IdleCredentialRestartBusy, true)
	previousExpiry := mcpRenewalEpoch.Add(2 * time.Hour)
	h.cp.answer(renewedReply("mcp-b", previousExpiry), notDueReply(previousExpiry.Add(18*time.Hour), 3600))

	h.pass(0)
	if h.installedToken() != "mcp-b" || h.host.restartCount() != 1 {
		t.Fatalf("token %q restarts %d after the renewal", h.installedToken(), h.host.restartCount())
	}
	h.pass(time.Hour)
	if h.host.restartCount() != 2 || h.state().reported {
		t.Fatalf("before the stop: restarts %d, reported %v", h.host.restartCount(), h.state().reported)
	}
	h.pass(time.Hour)
	waitFor(t, func() bool { return h.cp.reportsWith("renewed_never_idle") == 1 }, "never-idle hard stop recorded")
	h.pass(time.Minute)
	if !h.state().reported || h.state().token != "mcp-b" {
		t.Fatal("the hard stop is no longer marked recorded for this token")
	}
	if h.cp.reportsWith(samMcpTokenRenewalReportSource) != 1 {
		t.Fatal("the report does not carry its source")
	}

	h.host.set(acp.IdleCredentialRestartRestarted, true)
	before := h.host.restartCount()
	h.pass(time.Minute)
	h.pass(time.Minute)
	if got := h.host.restartCount() - before; got != 1 {
		t.Fatalf("restarts after the session went idle = %d, want 1", got)
	}
}

// A session that goes idle only after the previous token's lifetime passed, between two
// passes, still ran past it: the restart records that once.
func TestSamMcpTokenRenewal_IdleOnlyAfterTheLifetimeIsRecordedOnRestart(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	h.host.set(acp.IdleCredentialRestartBusy, true)
	previousExpiry := mcpRenewalEpoch.Add(2 * time.Hour)
	h.cp.answer(renewedReply("mcp-b", previousExpiry), notDueReply(previousExpiry.Add(18*time.Hour), 3600))

	h.pass(0)
	if h.state().reported {
		t.Fatal("recorded before the lifetime passed")
	}
	h.host.set(acp.IdleCredentialRestartRestarted, true)
	h.pass(3 * time.Hour)
	waitFor(t, func() bool { return h.cp.reportsWith("renewed_never_idle") == 1 }, "hard stop recorded on the late restart")
	h.pass(time.Minute)
	if h.cp.reportsWith("renewed_never_idle") != 1 {
		t.Fatal("the hard stop was recorded more than once")
	}
}

// Instant answers that renewal is unavailable: no retry for that token, the session
// carries on, and an agent still running past the lifetime is recorded once.
func TestSamMcpTokenRenewal_UnavailableLatchesAndRecordsALifetimePassedWhileRunning(t *testing.T) {
	for _, tc := range []struct {
		name    string
		running bool
		want    int
	}{
		{name: "agent still running", running: true, want: 1},
		{name: "agent slept", running: false, want: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newMcpRenewalHarness(t, "mcp-a")
			h.host.set(acp.IdleCredentialRestartRestarted, tc.running)
			expiry := mcpRenewalEpoch.Add(2 * time.Hour)
			h.cp.answer(reply(403, `{"error":"MCP_TOKEN_RENEWAL_UNAVAILABLE","message":"x","details":{"expiresAt":"`+
				expiry.Format(time.RFC3339)+`"}}`))

			h.pass(0)
			h.pass(time.Hour)
			if h.cp.requestCount() != 1 || h.state().reported {
				t.Fatalf("requests %d reported %v before the lifetime", h.cp.requestCount(), h.state().reported)
			}
			h.pass(time.Hour)
			h.pass(time.Hour)
			if h.state().reported != (tc.want == 1) {
				t.Fatalf("reported = %v, want %v", h.state().reported, tc.want == 1)
			}
			if tc.want == 1 {
				waitFor(t, func() bool { return h.cp.reportsWith("renewal_unavailable_lifetime_passed") == 1 }, "lifetime-passed report sent")
			}
			if h.cp.requestCount() != 1 || h.installedToken() != "mcp-a" || h.host.restartCount() != 0 {
				t.Fatalf("requests %d token %q restarts %d: unavailable must leave the session alone",
					h.cp.requestCount(), h.installedToken(), h.host.restartCount())
			}
		})
	}
}

// A refused token is never presented again; a new token starts over.
func TestSamMcpTokenRenewal_RefusalLatchesUntilTheTokenChanges(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	h.cp.answer(reply(404, `{"error":"NOT_FOUND","message":"MCP token not found"}`))
	h.pass(0)
	h.pass(2 * time.Hour)
	if h.cp.requestCount() != 1 || h.installedToken() != "mcp-a" {
		t.Fatalf("requests %d token %q after a refusal", h.cp.requestCount(), h.installedToken())
	}
	h.setToken("mcp-c")
	h.cp.answer(notDueReply(mcpRenewalEpoch.Add(24*time.Hour), 3600))
	h.pass(time.Minute)
	if h.cp.requestCount() != 2 || h.cp.requests[1].body["mcpToken"] != "mcp-c" {
		t.Fatalf("a new token was not checked (requests %d)", h.cp.requestCount())
	}
}

// Transient failures (including a lapsed workspace token and a node credential the
// heartbeat refreshes) back off with a doubling delay and leave the token in place.
func TestSamMcpTokenRenewal_TransientFailuresBackOff(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	h.cp.answer(
		reply(503, `{"error":"SERVICE_UNAVAILABLE"}`),
		reply(401, `{"error":"UNAUTHORIZED"}`),
		reply(403, `{"error":"NODE_CALLBACK_FORBIDDEN"}`),
		notDueReply(mcpRenewalEpoch.Add(24*time.Hour), 3600),
	)
	h.pass(0) // 1st failure: retry in 1m
	h.pass(59 * time.Second)
	if h.cp.requestCount() != 1 {
		t.Fatalf("retried before the delay: %d", h.cp.requestCount())
	}
	h.pass(time.Second) // 2nd failure: retry in 2m
	h.pass(time.Minute)
	if h.cp.requestCount() != 2 {
		t.Fatalf("retried before the doubled delay: %d", h.cp.requestCount())
	}
	h.pass(time.Minute) // 3rd failure: retry in 4m
	h.pass(4 * time.Minute)
	if h.cp.requestCount() != 4 || h.installedToken() != "mcp-a" {
		t.Fatalf("requests %d token %q", h.cp.requestCount(), h.installedToken())
	}
}

func TestParseSamMcpTokenRenewalResponse(t *testing.T) {
	expiry := "2026-12-28T09:00:00Z"
	for _, tc := range []struct {
		name   string
		status int
		body   string
		want   samMcpTokenRenewalOutcome
	}{
		{"renewed", 200, `{"renewed":true,"token":"t","expiresAt":"` + expiry + `","previousExpiresAt":"` + expiry + `"}`, samMcpTokenRenewed},
		{"renewed without token", 200, `{"renewed":true,"previousExpiresAt":"` + expiry + `"}`, samMcpTokenRenewalTransientFailure},
		{"renewed without previous expiry", 200, `{"renewed":true,"token":"t"}`, samMcpTokenRenewalTransientFailure},
		{"not due", 200, `{"renewed":false,"expiresAt":"` + expiry + `"}`, samMcpTokenRenewalNotDue},
		{"intermediary page", 200, `<html>`, samMcpTokenRenewalTransientFailure},
		{"unavailable", 403, `{"error":"MCP_TOKEN_RENEWAL_UNAVAILABLE","details":{"expiresAt":"` + expiry + `"}}`, samMcpTokenRenewalUnavailable},
		{"node credential", 401, `{"error":"NODE_CALLBACK_UNAUTHORIZED"}`, samMcpTokenRenewalTransientFailure},
		{"workspace token lapsed", 401, `{"error":"UNAUTHORIZED"}`, samMcpTokenRenewalTransientFailure},
		{"rate limited", 429, `{"error":"RATE_LIMIT_EXCEEDED"}`, samMcpTokenRenewalTransientFailure},
		{"successor not visible", 503, `{"error":"SERVICE_UNAVAILABLE"}`, samMcpTokenRenewalTransientFailure},
		{"foreign token", 403, `{"error":"FORBIDDEN"}`, samMcpTokenRenewalRefused},
		{"past lifetime", 404, `{"error":"NOT_FOUND"}`, samMcpTokenRenewalRefused},
		{"workspace gone", 410, `{"error":"GONE"}`, samMcpTokenRenewalRefused},
		{"edge challenge page", 403, `<html>challenge</html>`, samMcpTokenRenewalTransientFailure},
		{"intermediary 404 page", 404, `<html>not found</html>`, samMcpTokenRenewalTransientFailure},
		{"empty 403", 403, ``, samMcpTokenRenewalTransientFailure},
		{"JSON without a SAM code", 403, `{"message":"blocked"}`, samMcpTokenRenewalTransientFailure},
	} {
		t.Run(tc.name, func(t *testing.T) {
			answer := parseSamMcpTokenRenewalResponse(tc.status, http.StatusText(tc.status), []byte(tc.body))
			if answer.outcome != tc.want {
				t.Fatalf("outcome = %v, want %v", answer.outcome, tc.want)
			}
			if strings.Contains(answer.detail, `"t"`) {
				t.Fatal("detail carries the token")
			}
			if tc.want == samMcpTokenRenewalUnavailable && answer.expiresAt.IsZero() {
				t.Fatal("unavailable answer lost its expiry")
			}
		})
	}
}

// A session whose agent is never restarted for a renewal keeps the renewed token for its
// next start; if the agent is still running past the previous token's lifetime, that is
// recorded once.
func TestSamMcpTokenRenewal_UnsupportedRestartRecordsTheHardStopOnce(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	h.host.set(acp.IdleCredentialRestartUnsupported, true)
	previousExpiry := mcpRenewalEpoch.Add(2 * time.Hour)
	h.cp.answer(renewedReply("mcp-b", previousExpiry), notDueReply(previousExpiry.Add(18*time.Hour), 3600))

	h.pass(0)
	if h.installedToken() != "mcp-b" || !h.state().restartPending || h.state().reported {
		t.Fatalf("token %q pending %v reported %v after the renewal", h.installedToken(), h.state().restartPending, h.state().reported)
	}
	h.pass(3 * time.Hour)
	waitFor(t, func() bool { return h.cp.reportsWith("renewed_restart_unsupported") == 1 }, "unsupported hard stop recorded")
	h.host.set(acp.IdleCredentialRestartNoProcess, false)
	h.pass(time.Minute)
	if h.state().restartPending {
		t.Fatal("the pending restart was not cleared once the agent process ended")
	}
}

// Renewed twice before the agent could restart: the running agent still holds the first
// token, so its lifetime is the one that decides the hard stop.
func TestSamMcpTokenRenewal_SecondRenewalKeepsTheRunningTokensExpiry(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	h.host.set(acp.IdleCredentialRestartBusy, true)
	firstExpiry := mcpRenewalEpoch.Add(2 * time.Hour)
	h.cp.answer(renewedReply("mcp-b", firstExpiry), renewedReply("mcp-c", firstExpiry.Add(18*time.Hour)),
		notDueReply(firstExpiry.Add(36*time.Hour), 3600))

	h.pass(0)
	h.pass(time.Hour) // second renewal (B to C) while the agent is still busy
	if h.installedToken() != "mcp-c" {
		t.Fatalf("installed token = %q, want mcp-c", h.installedToken())
	}
	if got := h.state().expiresAt; !got.Equal(firstExpiry) {
		t.Fatalf("tracked expiry = %s, want the running token's %s", got, firstExpiry)
	}
	h.pass(time.Hour + time.Minute)
	waitFor(t, func() bool { return h.cp.reportsWith("renewed_never_idle") == 1 }, "never-idle hard stop at the running token's lifetime")
}

// A refused token whose lifetime was known is recorded once if its agent outlives it.
func TestSamMcpTokenRenewal_RefusedTokenRecordsTheHardStopOnce(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	expiry := mcpRenewalEpoch.Add(2 * time.Hour)
	h.cp.answer(notDueReply(expiry, 60), reply(404, `{"error":"NOT_FOUND"}`))
	h.pass(0)
	h.pass(time.Minute)
	if !h.state().refused || h.state().reported {
		t.Fatalf("refused %v reported %v", h.state().refused, h.state().reported)
	}
	h.pass(2 * time.Hour)
	waitFor(t, func() bool { return h.cp.reportsWith("renewal_refused_lifetime_passed") == 1 }, "refused hard stop recorded")
	if h.cp.requestCount() != 2 {
		t.Fatalf("requests = %d: a refused token was presented again", h.cp.requestCount())
	}
}

// The node credential goes to the node's control plane URL. On an own machine that is the
// local broker, which swaps the slot secret for the node token; it must never be sent to
// the control plane directly.
func TestSamMcpTokenRenewal_UsesTheNodeControlPlaneURL(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("renewal went to the control plane directly: %s", r.URL.Path)
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(direct.Close)
	h.s.config.NodeControlPlaneURL = h.s.config.ControlPlaneURL
	h.s.config.ControlPlaneURL = direct.URL
	h.cp.answer(notDueReply(mcpRenewalEpoch.Add(24*time.Hour), 3600))
	h.pass(0)
	if h.cp.requestCount() != 1 {
		t.Fatalf("requests through the node URL = %d, want 1", h.cp.requestCount())
	}
}

// Production reaches the renewal pass through a successful node heartbeat, not by a
// direct call (rule 62): drive the real heartbeat and observe the renewal request.
func TestSamMcpTokenRenewal_RunsAfterASuccessfulHeartbeat(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	h.cp.answer(notDueReply(mcpRenewalEpoch.Add(24*time.Hour), 3600))
	if !h.s.sendNodeHeartbeat() {
		t.Fatal("setup: heartbeat failed")
	}
	waitFor(t, func() bool { return h.cp.requestCount() == 1 }, "renewal request after the heartbeat")
	if sent := h.cp.requests[0]; sent.body["mcpToken"] != "mcp-a" {
		t.Fatal("the heartbeat's renewal pass did not present the session's token")
	}
}
