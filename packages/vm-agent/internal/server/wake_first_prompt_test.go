package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/messagereport"
)

// Only the external coding harness is substituted. Capture what actually crosses ACP stdio.
func TestWakeFirstPromptACPProcess(t *testing.T) {
	url := os.Getenv("SAM_TEST_WAKE_PROMPT_URL")
	if url == "" {
		return
	}
	decoder, encoder := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if decoder.Decode(&req) != nil {
			os.Exit(0)
		}
		if len(req.ID) == 0 {
			continue
		}
		result := map[string]any{}
		switch req.Method {
		case "initialize":
			result = map[string]any{"protocolVersion": 1, "agentCapabilities": map[string]any{"loadSession": true}}
		case "session/new":
			result["sessionId"] = "fresh-wake-conversation"
		case "session/prompt":
			response, err := http.Post(url, "application/json", bytes.NewReader(req.Params))
			if err != nil {
				os.Exit(4)
			}
			io.Copy(io.Discard, response.Body)
			response.Body.Close()
			result["stopReason"] = "end_turn"
		}
		if encoder.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result}) != nil {
			os.Exit(2)
		}
	}
}

type wakePromptLauncher struct{ url string }

func (l wakePromptLauncher) Start(cfg acp.ProcessConfig) (*acp.AgentProcess, error) {
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	cfg.AcpCommand = executable
	cfg.AcpArgs = []string{"-test.run=^TestWakeFirstPromptACPProcess$"}
	cfg.EnvVars = append(cfg.EnvVars, "SAM_TEST_WAKE_PROMPT_URL="+l.url)
	return (acp.LocalLauncher{}).Start(cfg)
}

// Hold startup after it publishes HostReady but before its bootstrap prompt is admitted.
// This is an existing synchronous reporting boundary, not a bypass of prompt admission.
type wakeReadyBarrier struct {
	ready, release chan struct{}
	once           sync.Once
}

func (*wakeReadyBarrier) ReportError(error, string, string, map[string]interface{}) {}
func (*wakeReadyBarrier) ReportWarn(string, string, string, map[string]interface{}) {}
func (b *wakeReadyBarrier) ReportInfo(message, _, _ string, _ map[string]interface{}) {
	if message == "Agent ready" {
		b.once.Do(func() { close(b.ready); <-b.release })
	}
}

func TestFailedWakeInstructionsReachTheFirstAcceptedPrompt(t *testing.T) {
	for _, wake := range []string{"peer message", "schedule", "event", "person"} {
		t.Run(wake, func(t *testing.T) { testWakeFirstPrompt(t, wake, false, false) })
	}
}

func TestFailedWakeInstructionsThroughVersionedStart(t *testing.T) {
	testWakeFirstPrompt(t, "peer message", false, true)
}

func TestSuccessfulWakeAddsNoFailureInstructions(t *testing.T) {
	testWakeFirstPrompt(t, "person", true, false)
}

func TestFailedWakeInstructionsSurviveARefusedReceiptClaim(t *testing.T) {
	testWakeFirstPrompt(t, "claim refused", false, false)
}

func TestFailedWakeInstructionsAlsoAccompanyAHumanCommand(t *testing.T) {
	testWakeFirstPrompt(t, "/status", false, false)
}

func testWakeFirstPrompt(t *testing.T, wake string, restored, versioned bool) {
	t.Helper()
	modelPrompts := make(chan json.RawMessage, 4)
	releaseModel := make(chan struct{})
	var releaseModelOnce sync.Once
	release := func() { releaseModelOnce.Do(func() { close(releaseModel) }) }
	defer release()
	t.Cleanup(release)
	f := newWakePromptFixture(t, restored, modelPrompts, releaseModel)
	s := f.server
	receiptDB := prepareWakeReceiptClaim(t, s, wake, versioned)
	mirror := &wakeMirrorReporter{}
	s.acpConfig.MessageReporter = mirror
	restoreWakePromptFixture(t, s, restored)
	if !restored {
		unblock := startHeldWakeBootstrap(t, s, versioned)
		defer unblock()
	}
	// Every wake source converges on this versioned delivery endpoint. It wins the
	// admission gap while the asynchronous bootstrap is still held at readiness.
	if receiptDB != nil {
		refused := nodeManagementPOST(t, s, s.handleSendPrompt, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/prompt", map[string]any{"protocolVersion": 1, "deliveryId": "refused", "prompt": "Must never reach the model"})
		if refused.Code != http.StatusConflict {
			t.Fatalf("claim refusal=%d %s", refused.Code, refused.Body)
		}
		if _, err := receiptDB.Exec(`DROP TRIGGER refuse_claim`); err != nil {
			t.Fatal(err)
		}
	}
	prompt := "Wake from " + wake
	if strings.HasPrefix(wake, "/") {
		prompt = wake
	}
	response := nodeManagementPOST(t, s, s.handleSendPrompt, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/prompt", map[string]any{"protocolVersion": 1, "deliveryId": "wake-message", "messageId": "wake-message", "prompt": prompt})
	if response.Code != http.StatusAccepted {
		t.Fatalf("prompt=%d %s", response.Code, response.Body)
	}
	assertFirstNativeWakePrompt(t, modelPrompts, prompt, restored)

	release()
	s.sessionHostMu.Lock()
	host := s.sessionHosts["workspace-1:agent-1"]
	s.sessionHostMu.Unlock()
	waitUntil(t, func() bool { return host.Status() == acp.HostReady }, "first prompt completion")
	response = nodeManagementPOST(t, s, s.handleSendPrompt, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/prompt", map[string]any{"protocolVersion": 1, "deliveryId": "second-message", "prompt": "Next turn"})
	if response.Code != http.StatusAccepted {
		t.Fatalf("second prompt=%d", response.Code)
	}
	select {
	case raw := <-modelPrompts:
		if !strings.Contains(string(raw), "Next turn") || strings.Contains(string(raw), "recover_saved_files") {
			t.Fatalf("next turn repeated warning or lost message: %s", raw)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("second prompt never reached the harness")
	}
	waitUntil(t, func() bool { return host.Status() == acp.HostReady }, "second prompt completion")
	// Successful restore installs its own real reporter; its native no-warning control is above.
	if !restored {
		assertWakeMirrors(t, mirror, prompt)
	}
	s.shutdownReporter("workspace-1")
}

func prepareWakeReceiptClaim(t *testing.T, s *Server, wake string, versioned bool) *sql.DB {
	t.Helper()
	var receiptDB *sql.DB
	if versioned {
		initializeEvictionTestStore(t, s)
	}
	if wake == "claim refused" {
		path := initializeEvictionTestStore(t, s)
		var err error
		receiptDB, err = sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = receiptDB.Close() })
		if _, err = receiptDB.Exec(`PRAGMA busy_timeout = 5000`); err != nil {
			t.Fatal(err)
		}
		if _, err = receiptDB.Exec(`CREATE TRIGGER refuse_claim BEFORE UPDATE OF state ON prompt_delivery_receipts WHEN NEW.state = 'in_flight' BEGIN SELECT RAISE(FAIL, 'test claim refusal'); END`); err != nil {
			t.Fatal(err)
		}
	}
	return receiptDB
}

func startHeldWakeBootstrap(t *testing.T, s *Server, versioned bool) func() {
	t.Helper()
	barrier := &wakeReadyBarrier{ready: make(chan struct{}), release: make(chan struct{})}
	s.acpConfig.ErrorReporter = barrier
	var once sync.Once
	unblock := func() { once.Do(func() { close(barrier.release) }) }
	t.Cleanup(unblock)
	// The API generation of this block is covered through the real TaskRunner wake tests.
	start := map[string]any{"agentType": "openai-codex", "initialPrompt": "Read the saved transcript and continue.", "injectedInstructions": "Files from this chat's last sleep are missing. Call recover_saved_files before continuing work that depended on them.", "settingsResolved": true}
	if versioned {
		start["protocolVersion"], start["deliveryId"] = 1, "bootstrap"
	}
	response := nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/start", start)
	if response.Code != http.StatusAccepted {
		t.Fatalf("start=%d %s", response.Code, response.Body)
	}
	select {
	case <-barrier.ready:
	case <-time.After(5 * time.Second):
		t.Fatal("startup never published readiness")
	}
	return unblock
}

func assertFirstNativeWakePrompt(t *testing.T, modelPrompts <-chan json.RawMessage, prompt string, restored bool) {
	t.Helper()
	select {
	case raw := <-modelPrompts:
		var got struct{ Prompt []struct{ Text string } }
		if err := json.Unmarshal(raw, &got); err != nil {
			t.Fatal(err)
		}
		if len(got.Prompt) == 0 || got.Prompt[0].Text != prompt {
			t.Fatalf("queued message was not first: %s", raw)
		}
		if strings.Contains(string(raw), "recover_saved_files") == restored {
			t.Fatalf("restored=%t: first native prompt recovery instructions wrong: %s", restored, raw)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("accepted prompt never reached the native harness")
	}

}

func newWakePromptFixture(t *testing.T, restored bool, modelPrompts chan<- json.RawMessage, releaseModel <-chan struct{}) *instantStartupFixture {
	t.Helper()
	f := newInstantStartupFixture(t, instantStartupScenario{handleExtra: func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.URL.Path == "/model-prompt":
			raw, _ := io.ReadAll(r.Body)
			modelPrompts <- raw
			<-releaseModel
			io.WriteString(w, `{}`)
		case strings.HasSuffix(r.URL.Path, "/session-snapshot/restore"):
			if restored {
				io.WriteString(w, `{"available":true,"status":"available","degradation":"none","manifest":{"agentType":"openai-codex","acpSessionId":"saved-acp","artifacts":{"home":{}}}}`)
			} else {
				// Simulated failure: the metadata request fails, without altering a real save.
				w.WriteHeader(http.StatusServiceUnavailable)
			}
		default:
			return false
		}
		return true
	}})
	return f
}

func restoreWakePromptFixture(t *testing.T, s *Server, restored bool) {
	t.Helper()
	s.messageReporters = make(map[string]*messagereport.Reporter)
	s.acpConfig.ProcessLauncher = wakePromptLauncher{s.config.ControlPlaneURL + "/model-prompt"}
	runtime := s.workspaces["workspace-1"]
	runtime.Repository, runtime.ProjectID, runtime.ChatSessionID = "", "project", "chat-1"
	runtime.WorkspaceDir = filepath.Join(t.TempDir(), "repo")
	runtime.ContainerWorkDir = runtime.WorkspaceDir
	s.config.WorkspaceDir, s.config.ContainerWorkDir = runtime.WorkspaceDir, runtime.WorkspaceDir
	if _, _, err := s.agentSessions.CreateRouted("workspace-1", "agent-1", "Asleep", "", "project", "chat-1"); err != nil {
		t.Fatal(err)
	}
	response := nodeManagementPOST(t, s, s.handleRestoreAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/restore", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "workspaceCallbackToken": "test-token"})
	var outcome struct{ Status string }
	if err := json.Unmarshal(response.Body.Bytes(), &outcome); err != nil {
		t.Fatal(err)
	}
	wantStatus := "degraded"
	if restored {
		wantStatus = "restored"
	}
	if response.Code != http.StatusOK || outcome.Status != wantStatus {
		t.Fatalf("restore=%d %s", response.Code, response.Body)
	}
}

type wakeMirrorReporter struct {
	mu       sync.Mutex
	messages []acp.MessageReportEntry
}

func (r *wakeMirrorReporter) Enqueue(message acp.MessageReportEntry) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.messages = append(r.messages, message)
	return nil
}
func assertWakeMirrors(t *testing.T, r *wakeMirrorReporter, prompt string) {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	visible, system := 0, 0
	for _, m := range r.messages {
		if m.Content == prompt && m.Origin == "" {
			visible++
		}
		if strings.Contains(m.Content, "recover_saved_files") {
			if m.Origin != acp.OriginSystem {
				t.Fatalf("startup instructions lost system origin: %+v", m)
			}
			system++
		}
	}
	if visible != 1 || system != 1 {
		t.Fatalf("mirrors visible=%d system=%d; want one of each", visible, system)
	}
}
