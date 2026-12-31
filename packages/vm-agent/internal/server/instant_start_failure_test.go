package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
)

// A real ACP peer rejects session/new, before any prompt can run. No host status
// or completion callback is injected by the test.
func TestInstantRejectedACPProcess(t *testing.T) {
	if os.Getenv("SAM_TEST_INSTANT_REJECT_AUTH") != "1" {
		return
	}
	decoder, encoder := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if err := decoder.Decode(&req); err != nil {
			os.Exit(0)
		}
		if len(req.ID) == 0 {
			continue
		}
		response := map[string]any{"jsonrpc": "2.0", "id": req.ID}
		if req.Method == "session/new" || req.Method == "session/load" {
			waitForInstantTestHandshakeBarrier()
			if req.Method == "session/new" && os.Getenv("SAM_TEST_INSTANT_ACCEPT_AUTH") == "1" {
				response["result"] = map[string]any{"sessionId": "fresh-restored-acp"}
			} else {
				response["error"] = map[string]any{"code": -32000, "message": "Authentication required"}
			}
		} else if req.Method == "session/prompt" {
			setInstantTestPromptResponse(req.Params, response)
		} else {
			response["result"] = map[string]any{"protocolVersion": 1, "agentCapabilities": map[string]any{}}
		}
		if encoder.Encode(response) != nil {
			os.Exit(2)
		}
	}
}

func setInstantTestPromptResponse(params json.RawMessage, response map[string]any) {
	if appendInstantTestPrompt(params) != nil {
		os.Exit(4)
	}
	if folder := os.Getenv("SAM_TEST_STATE_DENY_ON_PROMPT"); folder != "" {
		if os.Chmod(folder, 0o500) != nil {
			os.Exit(5)
		}
		response["error"] = map[string]any{"code": -32603, "message": "synthetic private-content-canary"}
		return
	}
	response["result"] = map[string]any{"stopReason": "end_turn"}
}

// appendInstantTestPrompt records what the agent process received, one JSON line per prompt.
func appendInstantTestPrompt(params json.RawMessage) error {
	path := os.Getenv("SAM_TEST_INSTANT_PROMPT_LOG")
	if path == "" {
		return nil
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = file.Write(append(params, '\n'))
	return err
}

func waitForInstantTestHandshakeBarrier() {
	barrierURL := os.Getenv("SAM_TEST_INSTANT_HANDSHAKE_BARRIER")
	if barrierURL == "" {
		return
	}
	resp, err := http.Get(barrierURL)
	if err != nil {
		os.Exit(3)
	}
	io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
}

type instantRejectedACPLauncher struct {
	handshakeBarrierURL string
	acceptAuth          bool
}

func (l instantRejectedACPLauncher) Start(cfg acp.ProcessConfig) (*acp.AgentProcess, error) {
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	cfg.AcpCommand = executable
	cfg.AcpArgs = []string{"-test.run=^TestInstantRejectedACPProcess$"}
	cfg.EnvVars = append(cfg.EnvVars, "SAM_TEST_INSTANT_REJECT_AUTH=1")
	if l.acceptAuth {
		cfg.EnvVars = append(cfg.EnvVars, "SAM_TEST_INSTANT_ACCEPT_AUTH=1")
	}
	if promptLog := os.Getenv("SAM_TEST_INSTANT_PROMPT_LOG"); promptLog != "" {
		cfg.EnvVars = append(cfg.EnvVars, "SAM_TEST_INSTANT_PROMPT_LOG="+promptLog)
	}
	if l.handshakeBarrierURL != "" {
		cfg.EnvVars = append(cfg.EnvVars, "SAM_TEST_INSTANT_HANDSHAKE_BARRIER="+l.handshakeBarrierURL)
	}
	return (acp.LocalLauncher{}).Start(cfg)
}

type instantStartupScenario struct {
	runtimeEnv                                                               []map[string]any
	name, mode                                                               string
	freshWorkspace, previousPrompt, previousACP, restored, sibling, retry503 bool
	siblingDuringHandshake, stoppedSibling                                   bool
	holdHandshake                                                            bool
	handleExtra                                                              func(http.ResponseWriter, *http.Request) bool
	// beforeRetry503 runs while the first delivery is being refused (retry503).
	beforeRetry503 func()
}

type instantStartupFixture struct {
	server           *Server
	received         chan map[string]any
	handshakeReached chan struct{}
	releaseHandshake func()
	// onAgentKey, when set, runs before the agent's credential is answered: agent selection is
	// under way then, outside the host's lock, with the host starting.
	onAgentKey atomic.Pointer[func()]
}

func TestInstantStartupFailureReportsTerminalTaskThroughStartEndpoint(t *testing.T) {
	for _, tc := range []instantStartupScenario{
		{name: "fresh conversation", mode: config.TaskModeConversation, freshWorkspace: true},
		{name: "fresh task", mode: config.TaskModeTask, freshWorkspace: true},
		{name: "conversation restart preserves work", mode: config.TaskModeConversation, freshWorkspace: true, previousPrompt: true},
		{name: "task restart preserves work", mode: config.TaskModeTask, freshWorkspace: true, previousPrompt: true},
		{name: "prior ACP context preserves work", mode: config.TaskModeConversation, freshWorkspace: true, previousACP: true},
		{name: "existing workspace default preserves work", mode: config.TaskModeConversation},
		{name: "degraded restore preserves work", mode: config.TaskModeConversation, restored: true},
		{name: "sibling session preserves work", mode: config.TaskModeConversation, freshWorkspace: true, sibling: true},
		{name: "sibling created during handshake preserves work", mode: config.TaskModeConversation, freshWorkspace: true, siblingDuringHandshake: true},
		{name: "stopped sibling during handshake preserves work", mode: config.TaskModeConversation, freshWorkspace: true, siblingDuringHandshake: true, stoppedSibling: true},
		{name: "fresh failure retries service unavailable", mode: config.TaskModeConversation, freshWorkspace: true, retry503: true},
	} {
		t.Run(tc.name, tc.run)
	}
}

func (tc instantStartupScenario) run(t *testing.T) {
	f := newInstantStartupFixture(t, tc)
	f.prepareSession(t, tc)
	response := nodeManagementPOST(t, f.server, f.server.handleStartAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{"agentType": "openai-codex", "initialPrompt": "hello", "projectId": "project-1", "taskId": "task-1", "taskMode": tc.mode, "settingsResolved": true, "freshWorkspace": tc.freshWorkspace})
	if response.Code != http.StatusAccepted {
		t.Fatalf("start=%d %s", response.Code, response.Body.String())
	}
	if tc.siblingDuringHandshake {
		f.admitSiblingDuringHandshake(t, tc.stoppedSibling)
	}
	select {
	case body := <-f.received:
		expectedCode := agentStartupFailedStopReason
		if !tc.freshWorkspace {
			expectedCode = "agent_prompt_failed"
		}
		if body["toStatus"] != "failed" || body["errorMessage"] != expectedCode {
			t.Fatalf("startup classification got %#v, want failed/%s", body, expectedCode)
		}
		if tc.freshWorkspace && body["startupAgentSessionId"] != "agent-1" {
			t.Fatalf("startup failure did not identify its actual agent session: %#v", body)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("startup failure never reached task callback")
	}
}

func newInstantStartupFixture(t *testing.T, tc instantStartupScenario) *instantStartupFixture {
	t.Helper()
	f := &instantStartupFixture{received: make(chan map[string]any, 4), handshakeReached: make(chan struct{})}
	releaseHandshake := make(chan struct{})
	var handshakeOnce, handshakeSignal sync.Once
	f.releaseHandshake = func() { handshakeOnce.Do(func() { close(releaseHandshake) }) }
	var attempts atomic.Int32
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/handshake-barrier":
			handshakeSignal.Do(func() { close(f.handshakeReached) })
			<-releaseHandshake
			io.WriteString(w, `{}`)
		case strings.HasSuffix(r.URL.Path, "/agent-key"):
			if hook := f.onAgentKey.Load(); hook != nil {
				(*hook)()
			}
			io.WriteString(w, `{"apiKey":"test-only-invalid","credentialKind":"api-key","credentialProvider":"openai","providerMode":"direct"}`)
		case strings.HasSuffix(r.URL.Path, "/runtime-assets"):
			env := append([]map[string]any{{"key": "SAM_CODEX_C2_CANDIDATE", "value": "0"}}, tc.runtimeEnv...)
			_ = json.NewEncoder(w).Encode(map[string]any{"workspaceId": "workspace-1", "envVars": env, "files": []any{}})
		case strings.HasSuffix(r.URL.Path, "/status/callback"):
			f.receiveCallback(t, tc, w, r, &attempts)
		default:
			if tc.handleExtra != nil && tc.handleExtra(w, r) {
				return
			}
			io.WriteString(w, `{}`)
		}
	}))
	t.Cleanup(func() { f.releaseHandshake(); control.Close() })
	bin := t.TempDir()
	installACPAdapterFixtureShims(t, bin)
	s := newEvictionTestServer()
	initializeEvictionTestStore(t, s)
	f.server = s
	// This in-process harness shares the test runner namespace; process inventory
	// is exercised separately against real child processes.
	s.startupPreservationProcessCheck = func(context.Context) error { return nil }
	s.config.NodeID = "node-test"
	s.config.Role = config.RoleStandalone
	s.config.ContainerMode = false
	s.config.ControlPlaneURL = control.URL
	s.config.CallbackToken = "test-token"
	s.config.ACPTerminalActivityReportAttempts = 3
	s.config.ACPTerminalActivityReportBackoff = time.Millisecond
	s.config.ACPActivityReportTimeout = time.Second
	launcher := instantRejectedACPLauncher{}
	if tc.siblingDuringHandshake || tc.holdHandshake {
		launcher.handshakeBarrierURL = control.URL + "/handshake-barrier"
	}
	s.acpConfig = acp.GatewayConfig{ControlPlaneURL: control.URL, CallbackToken: "test-token", NodeID: "node-test", ProcessLauncher: launcher, ContainerWorkDir: bin, SettingsResolved: true, TerminalActivityReportAttempts: 1, ActivityReportTimeout: time.Second}
	s.workspaces["workspace-1"] = &WorkspaceRuntime{ID: "workspace-1", Repository: "org/repo", Branch: "main", Status: "running", WorkspaceDir: filepath.Join(bin, "repo"), ContainerWorkDir: bin, CallbackToken: "test-token"}
	t.Cleanup(func() {
		f.releaseHandshake()
		s.sessionHostMu.Lock()
		host := s.sessionHosts["workspace-1:agent-1"]
		s.sessionHostMu.Unlock()
		if host != nil {
			host.Stop()
		}
	})
	return f
}

func (f *instantStartupFixture) receiveCallback(t *testing.T, tc instantStartupScenario, w http.ResponseWriter, r *http.Request, attempts *atomic.Int32) {
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		t.Error(err)
	}
	count := attempts.Add(1)
	if count == 1 && tc.retry503 {
		if tc.beforeRetry503 != nil {
			tc.beforeRetry503()
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		io.WriteString(w, `{"error":"temporary failure"}`)
		return
	}
	if tc.retry503 && count != 2 {
		t.Errorf("callback attempts=%d, want transient failure then success", count)
	}
	f.received <- body
	io.WriteString(w, `{}`)
}

func (f *instantStartupFixture) prepareSession(t *testing.T, tc instantStartupScenario) {
	t.Helper()
	s := f.server
	if _, _, err := s.agentSessions.Create("workspace-1", "agent-1", "Agent", ""); err != nil {
		t.Fatal(err)
	}
	if tc.previousPrompt {
		if err := s.agentSessions.UpdateLastPrompt("workspace-1", "agent-1", "previous work"); err != nil {
			t.Fatal(err)
		}
	}
	if tc.previousACP || tc.restored {
		if err := s.agentSessions.UpdateAcpSessionID("workspace-1", "agent-1", "saved-acp", "openai-codex"); err != nil {
			t.Fatal(err)
		}
	}
	if tc.restored {
		s.prepareFreshSessionAfterDegradedRestore("workspace-1", "agent-1", errors.New("saved agent context unavailable"))
	}
	if tc.sibling {
		if _, _, err := s.agentSessions.Create("workspace-1", "previous-agent", "Existing work", ""); err != nil {
			t.Fatal(err)
		}
		if err := s.agentSessions.UpdateLastPrompt("workspace-1", "previous-agent", "existing work"); err != nil {
			t.Fatal(err)
		}
	}
}

func (f *instantStartupFixture) admitSiblingDuringHandshake(t *testing.T, stop bool) {
	t.Helper()
	select {
	case <-f.handshakeReached:
	case <-time.After(5 * time.Second):
		t.Fatal("ACP peer never reached handshake barrier")
	}
	s := f.server
	created := nodeManagementPOST(t, s, s.handleCreateAgentSession, "workspace-1", "sibling-agent", "/workspaces/workspace-1/agent-sessions", map[string]any{"sessionId": "sibling-agent", "label": "Sibling created during startup"})
	if created.Code != http.StatusCreated {
		t.Fatalf("sibling create=%d %s", created.Code, created.Body.String())
	}
	if stop {
		stopped := nodeManagementPOST(t, s, s.handleStopAgentSession, "workspace-1", "sibling-agent", "/workspaces/workspace-1/agent-sessions/sibling-agent/stop", nil)
		if stopped.Code != http.StatusOK {
			t.Fatalf("sibling stop=%d %s", stopped.Code, stopped.Body.String())
		}
	}
	f.releaseHandshake()
}

func TestInstantStartupCallbackDeliveryBudget(t *testing.T) {
	for _, tc := range []struct {
		name                       string
		status, wantAttempts       int
		transportFailure, ordinary bool
	}{
		{name: "server failure exhausts configured budget", status: http.StatusServiceUnavailable, wantAttempts: 3},
		{name: "transport failure exhausts configured budget", transportFailure: true, wantAttempts: 3},
		{name: "terminal credential rejection exits", status: http.StatusUnauthorized, wantAttempts: 1},
		{name: "terminal workspace exits", status: http.StatusGone, wantAttempts: 1},
		{name: "success exits", status: http.StatusOK, wantAttempts: 1},
		{name: "ordinary callback behavior unchanged", status: http.StatusServiceUnavailable, ordinary: true, wantAttempts: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var attempts atomic.Int32
			control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempts.Add(1)
				if tc.transportFailure {
					conn, _, err := w.(http.Hijacker).Hijack()
					if err != nil {
						t.Error(err)
						return
					}
					conn.Close()
					return
				}
				w.WriteHeader(tc.status)
			}))
			defer control.Close()
			s := newEvictionTestServer()
			s.config.ACPTerminalActivityReportAttempts = 3
			s.config.ACPTerminalActivityReportBackoff = time.Millisecond
			s.config.ACPActivityReportTimeout = time.Second
			code := agentStartupFailedStopReason
			if tc.ordinary {
				code = "agent_prompt_failed"
			}
			s.postTaskCallback(control.URL, "task-1", "test-token", map[string]interface{}{"toStatus": "failed", "errorMessage": code})
			if got := attempts.Load(); got != int32(tc.wantAttempts) {
				t.Fatalf("callback attempts=%d, want %d", got, tc.wantAttempts)
			}
		})
	}
}
