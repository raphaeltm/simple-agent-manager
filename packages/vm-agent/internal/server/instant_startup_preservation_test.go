package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/gorilla/websocket"
	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/messagereport"
)

type startupSnapshotStore struct {
	mu        sync.Mutex
	manifest  snapshotManifest
	artifacts map[string][]byte
	config    map[string]any // prepare and restore config; nil for the default
	calls     []string       // progress steps and uploads, in order
	// download sends an artifact to a wake; nil sends it at once.
	download func(w http.ResponseWriter, r *http.Request, artifact []byte)
}

func (store *startupSnapshotStore) serve(w http.ResponseWriter, r *http.Request) bool {
	store.mu.Lock()
	defer store.mu.Unlock()
	snapshotConfig := store.config
	if snapshotConfig == nil {
		snapshotConfig = map[string]any{"totalBudgetBytes": 16 * 1024 * 1024, "entryThresholdBytes": 8 * 1024 * 1024}
	}
	switch {
	case strings.HasSuffix(r.URL.Path, "/session-snapshot/prepare"):
		json.NewEncoder(w).Encode(map[string]any{"generation": "startup-generation", "config": snapshotConfig, "upload": map[string]string{"home": "/upload/home", "wip": "/upload/wip"}})
	case strings.HasSuffix(r.URL.Path, "/session-snapshot/progress"):
		var body struct {
			Step string `json:"step"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		store.calls = append(store.calls, body.Step)
		w.Write([]byte(`{}`))
	case strings.HasPrefix(r.URL.Path, "/upload/"):
		store.calls = append(store.calls, r.URL.Path)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "upload failed", http.StatusInternalServerError)
			return true
		}
		store.artifacts[strings.TrimPrefix(r.URL.Path, "/upload/")] = body
		w.WriteHeader(http.StatusNoContent)
	case strings.HasSuffix(r.URL.Path, "/session-snapshot/complete"):
		var body struct {
			Manifest snapshotManifest `json:"manifest"`
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil {
			http.Error(w, "bad manifest", http.StatusBadRequest)
			return true
		}
		store.manifest = body.Manifest
		json.NewEncoder(w).Encode(map[string]string{"status": body.Manifest.Status, "degradation": body.Manifest.Degradation})
	case strings.HasSuffix(r.URL.Path, "/session-snapshot/restore"):
		// Like requireReadableHomeCompression in the Worker.
		if saved := store.manifest.Artifacts["home"].Compression; saved != "" && r.URL.Query().Get("homeCompression") != saved {
			http.Error(w, "agent cannot read the saved session", http.StatusServiceUnavailable)
			return true
		}
		base := "http://" + r.Host
		restore := snapshotRestoreResponse{Available: true, Status: store.manifest.Status, Degradation: store.manifest.Degradation, BaseCommit: store.manifest.BaseCommit, Manifest: &store.manifest, Download: struct {
			Home     string `json:"home"`
			WIP      string `json:"wip"`
			Manifest string `json:"manifest"`
		}{Home: base + "/download/home", WIP: base + "/download/wip"}}
		encodedConfig, _ := json.Marshal(snapshotConfig)
		if json.Unmarshal(encodedConfig, &restore.Config) != nil {
			http.Error(w, "bad config", http.StatusInternalServerError)
			return true
		}
		json.NewEncoder(w).Encode(restore)
	case strings.HasPrefix(r.URL.Path, "/download/"):
		artifact := store.artifacts[strings.TrimPrefix(r.URL.Path, "/download/")]
		if store.download != nil {
			store.download(w, r, artifact)
		} else {
			w.Write(artifact)
		}
	default:
		return false
	}
	return true
}

// The startup error is triggered by the real accepted start endpoint and ACP
// handshake. During that handshake an ordinary workspace command writes then exits.
// The production capture and restore handlers must preserve those bytes and
// report restored only after a real fresh ACP session becomes ready.
func TestInstantStartupFailurePreservesCommandWorkThroughFreshHarnessRoundTrip(t *testing.T) {
	repo, remote := initSnapshotRemoteRepo(t)
	home := t.TempDir()
	isolateStartupSnapshotHome(t, home)
	mustWriteSnapshotFile(t, home, "personal-notes.txt", "home work survives")
	store := &startupSnapshotStore{artifacts: make(map[string][]byte)}
	f := newInstantStartupFixture(t, instantStartupScenario{mode: config.TaskModeConversation, freshWorkspace: true, holdHandshake: true, handleExtra: store.serve})
	f.prepareSession(t, instantStartupScenario{})
	s := f.server
	runtime := s.workspaces["workspace-1"]
	runtime.WorkspaceDir, runtime.ContainerWorkDir = repo, repo
	runtime.ProjectID, runtime.ChatSessionID = "project-1", "chat-1"
	s.config.WorkspaceDir, s.config.ContainerWorkDir = repo, repo
	response := nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{"agentType": "openai-codex", "initialPrompt": "hello", "projectId": "project-1", "taskId": "task-1", "taskMode": config.TaskModeConversation, "settingsResolved": true, "freshWorkspace": true})
	if response.Code != http.StatusAccepted {
		t.Fatalf("start=%d %s", response.Code, response.Body.String())
	}
	select {
	case <-f.handshakeReached:
	case <-time.After(5 * time.Second):
		t.Fatal("ACP handshake barrier not reached")
	}
	runStartupWorkspaceCommand(t, runtime, "printf 'command work survives' > command-edit.txt\n")
	f.releaseHandshake()
	select {
	case body := <-f.received:
		if body["toStatus"] != "failed" || body["errorMessage"] != agentStartupFailedStopReason {
			t.Fatalf("startup failure did not reach preservation: %#v", body)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("startup callback missing")
	}
	hibernated := nodeManagementPOST(t, s, s.handleHibernateAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/hibernate", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "freshHarnessExpected": true})
	if hibernated.Code != http.StatusOK {
		t.Fatalf("hibernate=%d %s", hibernated.Code, hibernated.Body.String())
	}
	store.mu.Lock()
	manifest := store.manifest
	store.mu.Unlock()
	if manifest.Status != "available" || manifest.Degradation != "none" || manifest.HarnessResumeMode != "fresh" || manifest.AcpSessionID != "" || len(manifest.Skipped) != 0 {
		t.Fatalf("complete fresh-harness capture not produced: %#v", manifest)
	}
	destination := cloneSnapshotRemote(t, remote)
	destinationHome := t.TempDir()
	isolateStartupSnapshotHome(t, destinationHome)
	restored := restoreStartupSnapshot(t, f, destination)
	if restored["status"] != "restored" {
		t.Fatalf("wake did not establish a fresh ready harness: %#v", restored)
	}
	assertStartupPreservedFile(t, filepath.Join(destination, "command-edit.txt"), "command work survives")
	assertStartupPreservedFile(t, filepath.Join(destinationHome, "personal-notes.txt"), "home work survives")
}

// A command does not need a browser terminal or VM PTY to create workspace state.
func runStartupWorkspaceCommand(t *testing.T, runtime *WorkspaceRuntime, command string) {
	t.Helper()
	cmd := exec.Command("/bin/sh", "-c", command)
	cmd.Dir = runtime.WorkspaceDir
	if err := cmd.Run(); err != nil {
		t.Fatalf("workspace command: %v", err)
	}
}

// Keep a real boot-log upgrade active while the final-capture fence drains connections.
func openStartupPreservationLog(t *testing.T, s *Server, runtime *WorkspaceRuntime) *websocket.Conn {
	t.Helper()
	s.config.AllowedOrigins = []string{"*"}
	s.sessionManager = auth.NewSessionManager("session", false, time.Hour)
	session, err := s.sessionManager.CreateSession(&auth.Claims{RegisteredClaims: jwt.RegisteredClaims{Subject: "test-user"}, Workspace: runtime.ID})
	if err != nil {
		t.Fatal(err)
	}
	if s.bootLogBroadcasters == nil {
		s.bootLogBroadcasters = NewBootLogBroadcasterManager()
	}
	broadcaster := s.bootLogBroadcasters.GetOrCreate(runtime.ID)
	broadcaster.Broadcast("bootstrap", "running", "capture fixture connected")
	server := httptest.NewServer(s.startupPreservationHandler(s.handleBootLogWS))
	t.Cleanup(server.Close)
	header := http.Header{"Cookie": {"session=" + session.ID}, "X-SAM-Workspace-Id": {runtime.ID}}
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/boot-log/ws", header)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	var entry BootLogWSEntry
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if err := conn.ReadJSON(&entry); err != nil {
		t.Fatal(err)
	}
	if entry.Message != "capture fixture connected" {
		t.Fatalf("missing boot-log fixture: %#v", entry)
	}
	return conn
}

func restoreStartupSnapshot(t *testing.T, source *instantStartupFixture, destination string) map[string]any {
	t.Helper()
	result, _ := restoreStartupSnapshotServer(t, source, destination)
	return result
}

func restoreStartupSnapshotServer(t *testing.T, source *instantStartupFixture, destination string) (map[string]any, *Server) {
	t.Helper()
	withoutAutoMaintenance(t, destination)
	s := newEvictionTestServer()
	s.config.PersistenceDBPath = initializeEvictionTestStore(t, s)
	s.messageReporters = make(map[string]*messagereport.Reporter)
	s.config.Role, s.config.ContainerMode = config.RoleStandalone, false
	s.config.NodeID, s.config.WorkspaceID, s.config.ProjectID, s.config.ChatSessionID = "node-test", "workspace-1", "project-1", "chat-1"
	s.config.WorkspaceDir, s.config.ContainerWorkDir, s.config.ControlPlaneURL = destination, destination, source.server.config.ControlPlaneURL
	s.acpConfig = acp.GatewayConfig{ControlPlaneURL: s.config.ControlPlaneURL, CallbackToken: "test-token", NodeID: "node-test", ProcessLauncher: instantRejectedACPLauncher{acceptAuth: true}, ContainerWorkDir: destination, SettingsResolved: true, TerminalActivityReportAttempts: 1, ActivityReportTimeout: time.Second}
	s.workspaces["workspace-1"] = &WorkspaceRuntime{ID: "workspace-1", ProjectID: "project-1", ChatSessionID: "chat-1", Status: "running", WorkspaceDir: destination, ContainerWorkDir: destination, CallbackToken: "test-token"}
	t.Cleanup(func() { s.stopSessionHostsForWorkspace("workspace-1") })
	t.Cleanup(func() { s.shutdownReporter("workspace-1") })
	body := map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "workspaceCallbackToken": "test-token", "runtimeContract": map[string]any{"version": 1, "agentType": "openai-codex", "permissionMode": "default", "settingsResolved": true}}
	response := nodeManagementPOST(t, s, s.handleRestoreAgentSession, "workspace-1", "restored-agent", "/workspaces/workspace-1/agent-sessions/restored-agent/restore", body)
	if response.Code != http.StatusOK {
		t.Fatalf("restore=%d %s", response.Code, response.Body.String())
	}
	var result map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result["status"] == "restored" {
		session, exists := s.agentSessions.Get("workspace-1", "restored-agent")
		if !exists || session.AcpSessionID != "fresh-restored-acp" {
			t.Fatalf("restored result had no new live ACP session: %#v", session)
		}
	}
	return result, s
}

func assertStartupPreservedFile(t *testing.T, path, want string) {
	t.Helper()
	got, err := os.ReadFile(path)
	if err != nil || string(got) != want {
		t.Fatalf("restored file %s=%q (%v), want %q", filepath.Base(path), got, err, want)
	}
}

func TestStartupSnapshotCaptureDoesNotRelabelMissingOrSkippedState(t *testing.T) {
	for _, tc := range []struct {
		name             string
		fresh, oversized bool
		wantDegradation  string
	}{
		{"ordinary missing ACP stays degraded", false, false, "agent-context-skipped"},
		{"unexpected skipped HOME stays degraded", true, true, "entries-skipped"},
	} {
		t.Run(tc.name, func(t *testing.T) { assertStartupCaptureControl(t, tc.fresh, tc.oversized, tc.wantDegradation) })
	}
}

func assertStartupCaptureControl(t *testing.T, fresh, oversized bool, degradation string) {
	t.Helper()
	repo, _ := initSnapshotRemoteRepo(t)
	home := t.TempDir()
	isolateStartupSnapshotHome(t, home)
	mustWriteSnapshotFile(t, home, "notes.txt", "saved HOME")
	if oversized {
		writeNestedHomeFile(t, home, ".codex/too-large.txt", strings.Repeat("x", 8*1024*1024+1))
	}
	store := &startupSnapshotStore{artifacts: make(map[string][]byte)}
	f := newInstantStartupFixture(t, instantStartupScenario{handleExtra: store.serve})
	f.prepareSession(t, instantStartupScenario{})
	s := f.server
	runtime := s.workspaces["workspace-1"]
	runtime.WorkspaceDir, runtime.ContainerWorkDir = repo, repo
	s.config.WorkspaceDir, s.config.ContainerWorkDir = repo, repo
	response := nodeManagementPOST(t, s, s.handleHibernateAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/hibernate", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "freshHarnessExpected": fresh})
	if response.Code != http.StatusOK {
		t.Fatalf("capture=%d %s", response.Code, response.Body.String())
	}
	store.mu.Lock()
	manifest := store.manifest
	store.mu.Unlock()
	if manifest.Status != "degraded" || manifest.Degradation != degradation {
		t.Fatalf("unsafe capture relabeled complete: %#v", manifest)
	}
	if manifest.HarnessResumeMode != "" || manifest.AgentType != "" {
		t.Fatalf("ordinary capture gained a fresh-harness marker: %#v", manifest)
	}
}

func TestFreshHarnessRestoreRequiresCompleteAndMatchedRecoveryPoint(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*snapshotManifest)
	}{
		{"unexpected skip", func(m *snapshotManifest) { m.Skipped = []snapshotSkippedEntry{{Path: "work", Reason: "not captured"}} }},
		{"missing HOME", func(m *snapshotManifest) { delete(m.Artifacts, "home") }},
		{"invalid WIP object", func(m *snapshotManifest) { m.Artifacts["wip"] = snapshotArtifact{} }},
		{"missing WIP and Git", func(m *snapshotManifest) { delete(m.Artifacts, "wip"); m.Git = nil }},
		{"unbound WIP", func(m *snapshotManifest) { m.BaseCommit = "" }},
		{"wrong agent", func(m *snapshotManifest) { m.AgentType = "claude-code" }},
		{"unexpected old ACP context", func(m *snapshotManifest) { m.AcpSessionID = "old-acp" }},
		{"degraded artifacts", func(m *snapshotManifest) { m.Status = "degraded"; m.Degradation = "home-skipped" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			manifest := snapshotManifest{HarnessResumeMode: "fresh", Status: "available", Degradation: "none", AgentType: "openai-codex", BaseCommit: "saved-commit", Git: &snapshotGitMetadata{Branch: "main"}, Artifacts: map[string]snapshotArtifact{"home": {SizeBytes: 512}, "wip": {SizeBytes: 512}}}
			tc.change(&manifest)
			if _, _, _, err := snapshotHarnessRestoreIdentity(&manifest, "agent-1", "openai-codex"); err == nil {
				t.Fatal("incomplete or mismatched fresh-harness recovery was accepted")
			}
		})
	}
}

func isolateStartupSnapshotHome(t *testing.T, home string) {
	t.Helper()
	// Configure every supported harness root as fixture data, including roots
	// that the developer environment may normally keep outside HOME.
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(home, ".claude"))
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, ".local", "share"))
}
