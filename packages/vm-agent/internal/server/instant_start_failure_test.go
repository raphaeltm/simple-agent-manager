package server

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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
		}
		if err := decoder.Decode(&req); err != nil {
			os.Exit(0)
		}
		if len(req.ID) == 0 {
			continue
		}
		response := map[string]any{"jsonrpc": "2.0", "id": req.ID}
		if req.Method == "session/new" || req.Method == "session/load" {
			response["error"] = map[string]any{"code": -32000, "message": "Authentication required"}
		} else {
			response["result"] = map[string]any{"protocolVersion": 1, "agentCapabilities": map[string]any{}}
		}
		if encoder.Encode(response) != nil {
			os.Exit(2)
		}
	}
}

type instantRejectedACPLauncher struct{}

func (instantRejectedACPLauncher) Start(cfg acp.ProcessConfig) (*acp.AgentProcess, error) {
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	cfg.AcpCommand = executable
	cfg.AcpArgs = []string{"-test.run=^TestInstantRejectedACPProcess$"}
	cfg.EnvVars = append(cfg.EnvVars, "SAM_TEST_INSTANT_REJECT_AUTH=1")
	return (acp.LocalLauncher{}).Start(cfg)
}

func TestInstantStartupFailureReportsTerminalTaskThroughStartEndpoint(t *testing.T) {
	for _, tc := range []struct {
		name, mode                                                               string
		freshWorkspace, previousPrompt, previousACP, restored, sibling, retry503 bool
	}{
		{name: "fresh conversation", mode: config.TaskModeConversation, freshWorkspace: true},
		{name: "fresh task", mode: config.TaskModeTask, freshWorkspace: true},
		{name: "conversation restart preserves work", mode: config.TaskModeConversation, freshWorkspace: true, previousPrompt: true},
		{name: "task restart preserves work", mode: config.TaskModeTask, freshWorkspace: true, previousPrompt: true},
		{name: "prior ACP context preserves work", mode: config.TaskModeConversation, freshWorkspace: true, previousACP: true},
		{name: "existing workspace default preserves work", mode: config.TaskModeConversation},
		{name: "degraded restore preserves work", mode: config.TaskModeConversation, restored: true},
		{name: "sibling session preserves work", mode: config.TaskModeConversation, sibling: true},
		{name: "fresh failure retries service unavailable", mode: config.TaskModeConversation, freshWorkspace: true, retry503: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mode := tc.mode
			bin := t.TempDir()
			installACPAdapterFixtureShims(t, bin)
			received := make(chan map[string]any, 4)
			var attempts atomic.Int32
			control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case strings.HasSuffix(r.URL.Path, "/agent-key"):
					io.WriteString(w, `{"apiKey":"test-only-invalid","credentialKind":"api-key","credentialProvider":"openai","providerMode":"direct"}`)
				case strings.HasSuffix(r.URL.Path, "/runtime-assets"):
					io.WriteString(w, `{"workspaceId":"workspace-1","envVars":[{"key":"SAM_CODEX_C2_CANDIDATE","value":"0"}],"files":[]}`)
				case strings.HasSuffix(r.URL.Path, "/status/callback"):
					var body map[string]any
					if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
						t.Error(err)
					}
					if attempts.Add(1) == 1 && tc.retry503 {
						w.WriteHeader(http.StatusServiceUnavailable)
						io.WriteString(w, `{"error":"temporary failure"}`)
						return
					}
					received <- body
					io.WriteString(w, `{}`)
				default:
					io.WriteString(w, `{}`)
				}
			}))
			defer control.Close()
			s := newEvictionTestServer()
			initializeEvictionTestStore(t, s)
			s.config.NodeID = "node-test"
			s.config.Role = config.RoleStandalone
			s.config.ContainerMode = false
			s.config.ControlPlaneURL = control.URL
			s.config.CallbackToken = "test-token"
			s.config.ACPTerminalActivityReportAttempts = 3
			s.config.ACPTerminalActivityReportBackoff = time.Millisecond
			s.config.ACPActivityReportTimeout = time.Second
			s.acpConfig = acp.GatewayConfig{ControlPlaneURL: control.URL, CallbackToken: "test-token", NodeID: "node-test", ProcessLauncher: instantRejectedACPLauncher{}, ContainerWorkDir: bin, SettingsResolved: true, TerminalActivityReportAttempts: 1, ActivityReportTimeout: time.Second}
			s.workspaces["workspace-1"] = &WorkspaceRuntime{ID: "workspace-1", Repository: "org/repo", Branch: "main", Status: "running", WorkspaceDir: filepath.Join(bin, "repo"), ContainerWorkDir: bin, CallbackToken: "test-token"}
			if _, _, err := s.agentSessions.Create("workspace-1", "agent-1", "Agent", ""); err != nil {
				t.Fatal(err)
			}
			if tc.previousPrompt {
				if err := s.agentSessions.UpdateLastPrompt("workspace-1", "agent-1", "previous work"); err != nil {
					t.Fatal(err)
				}
			}
			if tc.previousACP {
				if err := s.agentSessions.UpdateAcpSessionID("workspace-1", "agent-1", "saved-acp", "openai-codex"); err != nil {
					t.Fatal(err)
				}
			}
			if tc.restored {
				if err := s.agentSessions.UpdateAcpSessionID("workspace-1", "agent-1", "saved-acp", "openai-codex"); err != nil {
					t.Fatal(err)
				}
				// Production fallback removes the host/ACP identity after files have
				// restored. Empty agent history must not authorize workspace disposal.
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
			defer func() {
				s.sessionHostMu.Lock()
				host := s.sessionHosts["workspace-1:agent-1"]
				s.sessionHostMu.Unlock()
				if host != nil {
					host.Stop()
				}
			}()
			response := nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{"agentType": "openai-codex", "initialPrompt": "hello", "projectId": "project-1", "taskId": "task-1", "taskMode": mode, "settingsResolved": true, "freshWorkspace": tc.freshWorkspace})
			if response.Code != http.StatusAccepted {
				t.Fatalf("start=%d %s", response.Code, response.Body.String())
			}
			select {
			case body := <-received:
				expectedCode := "agent_start_failed"
				if !tc.freshWorkspace || tc.previousPrompt || tc.previousACP {
					expectedCode = "agent_prompt_failed"
				}
				if body["toStatus"] != "failed" || body["errorMessage"] != expectedCode {
					t.Fatalf("startup failure must release compute through terminal cleanup, got %#v", body)
				}
				if tc.retry503 && attempts.Load() != 2 {
					t.Fatalf("callback attempts=%d, want transient failure then success", attempts.Load())
				}
			case <-time.After(15 * time.Second):
				t.Fatal("startup failure never reached task callback")
			}
		})
	}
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
