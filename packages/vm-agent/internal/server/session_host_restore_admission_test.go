package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"runtime/pprof"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/messagereport"
)

// Real subprocess ACP peer: fake only the external harness, including LoadSession.
func TestHostRestoreAdmissionACPProcess(t *testing.T) {
	if os.Getenv("SAM_TEST_HOST_RESTORE_PEER") != "1" {
		return
	}
	decoder, encoder := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if decoder.Decode(&req) != nil {
			os.Exit(0)
		}
		if len(req.ID) == 0 {
			continue
		}
		result := map[string]any{}
		if req.Method == "initialize" {
			result = map[string]any{"protocolVersion": 1, "agentCapabilities": map[string]any{"loadSession": true}}
		}
		if req.Method == "session/new" {
			os.Exit(3)
		} // Native continuation must never fork.
		if encoder.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result}) != nil {
			os.Exit(2)
		}
	}
}

type hostRestoreAdmissionLauncher struct{}

func (hostRestoreAdmissionLauncher) Start(cfg acp.ProcessConfig) (*acp.AgentProcess, error) {
	executable, err := os.Executable()
	if err != nil {
		return nil, err
	}
	cfg.AcpCommand = executable
	cfg.AcpArgs = []string{"-test.run=^TestHostRestoreAdmissionACPProcess$"}
	cfg.EnvVars = append(cfg.EnvVars, "SAM_TEST_HOST_RESTORE_PEER=1")
	return (acp.LocalLauncher{}).Start(cfg)
}

func TestSnapshotRestoreOwnerRetainsInactiveRowAdmission(t *testing.T) {
	for _, status := range []agentsessions.Status{agentsessions.StatusStopped, agentsessions.StatusSuspended, agentsessions.StatusError} {
		t.Run(string(status), func(t *testing.T) {
			runSnapshotRestoreInactiveRow(t, status)
		})
	}
}

func runSnapshotRestoreInactiveRow(t *testing.T, status agentsessions.Status) {
	t.Helper()
	var f *instantStartupFixture
	f = newInstantStartupFixture(t, instantStartupScenario{handleExtra: func(w http.ResponseWriter, r *http.Request) bool {
		if !strings.HasSuffix(r.URL.Path, "/session-snapshot/restore") {
			return false
		}
		// The request was admitted while pristine. Real lifecycle writers can leave
		// this existing row inactive before snapshot hydration reaches Create.
		switch status {
		case agentsessions.StatusStopped:
			_, _ = f.server.agentSessions.Stop("workspace-1", "agent-1")
		case agentsessions.StatusSuspended:
			_, _ = f.server.agentSessions.Suspend("workspace-1", "agent-1")
		case agentsessions.StatusError:
			_ = f.server.agentSessions.MarkError("workspace-1", "agent-1", "openai-codex", "startup failed")
		}
		_, _ = w.Write([]byte(`{"available":true,"status":"available","degradation":"none","manifest":{"agentType":"openai-codex","acpSessionId":"saved-acp","artifacts":{"home":{}}}}`))
		return true
	}})
	s := f.server
	s.messageReporters = make(map[string]*messagereport.Reporter)
	s.acpConfig.ProcessLauncher = hostRestoreAdmissionLauncher{}
	runtime := s.workspaces["workspace-1"]
	runtime.Repository = ""
	runtime.ProjectID = "project"
	runtime.ChatSessionID = "chat-1"
	runtime.WorkspaceDir = filepath.Join(t.TempDir(), "repo")
	runtime.ContainerWorkDir = runtime.WorkspaceDir
	s.config.WorkspaceDir = runtime.WorkspaceDir
	s.config.ContainerWorkDir = runtime.WorkspaceDir
	if _, _, err := s.agentSessions.CreateRouted("workspace-1", "agent-1", "Restored", "", "project", "chat-1"); err != nil {
		t.Fatal(err)
	}
	response := nodeManagementPOST(t, s, s.handleRestoreAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/restore", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "workspaceCallbackToken": "test-token"})
	var result map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if response.Code != http.StatusOK || result["status"] != "restored" {
		t.Fatalf("inactive snapshot restore=%d %s", response.Code, response.Body.String())
	}
	s.sessionHostMu.Lock()
	host := s.sessionHosts["workspace-1:agent-1"]
	s.sessionHostMu.Unlock()
	current, _ := s.agentSessions.Get("workspace-1", "agent-1")
	if host == nil || host.Status() != acp.HostReady || current.AcpSessionID != "saved-acp" {
		t.Fatalf("snapshot did not load exact context: session=%+v host=%v", current, host)
	}
	s.shutdownReporter("workspace-1")
}

// Cancel the accepted operation at the real factory boundary, rather than at an
// earlier download. HTTP cancellation alone intentionally cannot cancel a restore.
func TestSnapshotOperationCancellationPreventsHostPublication(t *testing.T) {
	admitted := make(chan context.CancelFunc, 1)
	diagnostic := make(chan string, 1)
	var f *instantStartupFixture
	f = newInstantStartupFixture(t, instantStartupScenario{handleExtra: func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case strings.HasSuffix(r.URL.Path, "/session-snapshot/restore"):
			// Admission has registered the real attempt. Hold publication's mutex
			// until its goroutine reaches the factory, then cancel its own context.
			f.server.sessionHostMu.Lock()
			admitted <- f.server.sessionRestores["workspace-1:agent-1"].cancel
			_, _ = w.Write([]byte(`{"available":true,"status":"available","degradation":"none","manifest":{"agentType":"openai-codex","acpSessionId":"saved-acp","artifacts":{"home":{}}}}`))
			return true
		case strings.HasSuffix(r.URL.Path, "/session-snapshot/restore-result"):
			var result map[string]string
			_ = json.NewDecoder(r.Body).Decode(&result)
			diagnostic <- result["message"]
			_, _ = w.Write([]byte(`{}`))
			return true
		}
		return false
	}})
	s := f.server
	s.messageReporters = make(map[string]*messagereport.Reporter)
	s.acpConfig.ProcessLauncher = hostRestoreAdmissionLauncher{}
	runtime := s.workspaces["workspace-1"]
	runtime.Repository = ""
	runtime.ProjectID = "project"
	runtime.ChatSessionID = "chat-1"
	runtime.WorkspaceDir = filepath.Join(t.TempDir(), "repo")
	runtime.ContainerWorkDir = runtime.WorkspaceDir
	s.config.WorkspaceDir = runtime.WorkspaceDir
	s.config.ContainerWorkDir = runtime.WorkspaceDir
	if _, _, err := s.agentSessions.CreateRouted("workspace-1", "agent-1", "Restored", "", "project", "chat-1"); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		nodeManagementPOST(t, s, s.handleRestoreAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/restore", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "workspaceCallbackToken": "test-token"})
	}()
	var cancel context.CancelFunc
	select {
	case cancel = <-admitted:
	case <-time.After(5 * time.Second):
		t.Fatal("snapshot restore did not reach the control plane")
	}
	locked := true
	defer func() {
		if locked {
			s.sessionHostMu.Unlock()
		}
	}()
	waitForSnapshotFactoryBoundary(t)
	cancel()
	s.sessionHostMu.Unlock()
	locked = false
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled restore did not finish")
	}
	// This exact diagnostic proves refusal before NewSessionHost, rather than
	// publication followed by a cancelled ACP startup and compensating removal.
	select {
	case message := <-diagnostic:
		if !strings.Contains(message, "workspace session admission is fenced") {
			t.Fatalf("cancelled operation passed host publication: %s", message)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled restore did not report its admission refusal")
	}
	s.sessionHostMu.Lock()
	host := s.sessionHosts["workspace-1:agent-1"]
	s.sessionHostMu.Unlock()
	if host != nil {
		t.Fatal("cancelled snapshot operation published a host")
	}
	s.shutdownReporter("workspace-1")
}

func waitForSnapshotFactoryBoundary(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var stacks bytes.Buffer
		if err := pprof.Lookup("goroutine").WriteTo(&stacks, 2); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(stacks.String(), "(*Server).getOrCreateSessionHostForRestore(") {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("snapshot restore did not reach the host factory")
}
