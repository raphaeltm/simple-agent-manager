package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/callbackretry"
	"github.com/workspace/vm-agent/internal/messagereport"
	"github.com/workspace/vm-agent/internal/persistence"
)

func TestRestoreCredentialOutageKeepsSavedConversationAndCachedFence(t *testing.T) {
	var fetches, keys atomic.Int32
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/session-snapshot/restore"):
			fetches.Add(1)
			json.NewEncoder(w).Encode(map[string]any{"available": true, "status": "available", "degradation": "none",
				"manifest": map[string]any{"agentType": "openai-codex", "acpSessionId": "saved-acp", "artifacts": map[string]any{"home": map[string]any{}}}})
		case strings.HasSuffix(r.URL.Path, "/agent-key"):
			keys.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			w.Write([]byte(`{}`))
		}
	}))
	defer control.Close()
	f := newInstantStartupFixture(t, instantStartupScenario{})
	s := f.server
	s.messageReporters = make(map[string]*messagereport.Reporter)
	s.config.ControlPlaneURL, s.acpConfig.ControlPlaneURL = control.URL, control.URL
	s.acpConfig.AgentCredentialRetry = callbackretry.Config{InitialDelay: time.Millisecond,
		MaxDelay: time.Millisecond, MaxElapsed: time.Second, MaxAttempts: 2}
	runtime := s.workspaces["workspace-1"]
	runtime.Repository, runtime.ProjectID, runtime.ChatSessionID = "", "project", "chat-1"
	runtime.WorkspaceDir = filepath.Join(t.TempDir(), "repo")
	runtime.ContainerWorkDir = runtime.WorkspaceDir
	s.config.WorkspaceDir, s.config.ContainerWorkDir = runtime.WorkspaceDir, runtime.WorkspaceDir
	if _, _, err := s.agentSessions.CreateRouted("workspace-1", "agent-1", "Asleep", "", "project", "chat-1"); err != nil {
		t.Fatal(err)
	}
	if err := s.store.InsertTab(persistence.Tab{ID: "agent-1", WorkspaceID: "workspace-1", Type: "chat", AcpSessionID: "saved-acp"}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		response := nodeManagementPOST(t, s, s.handleRestoreAgentSession, "workspace-1", "agent-1",
			"/workspaces/workspace-1/agent-sessions/agent-1/restore", map[string]any{
				"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "workspaceCallbackToken": "test-token"})
		var outcome struct{ Status, Reason string }
		decodeErr := json.Unmarshal(response.Body.Bytes(), &outcome)
		if decodeErr != nil || response.Code != http.StatusServiceUnavailable || outcome.Status != "temporary_failure" || outcome.Reason != "agent_credential_unavailable" {
			t.Fatalf("temporary restore response = %d %s", response.Code, response.Body)
		}
		current, _ := s.agentSessions.Get("workspace-1", "agent-1")
		if current.AcpSessionID != "saved-acp" || current.AgentType != "openai-codex" {
			t.Fatalf("temporary outage discarded saved agent context: %+v", current)
		}
		tabs, err := s.store.ListTabs("workspace-1")
		if err != nil || len(tabs) != 1 || tabs[0].AcpSessionID != "saved-acp" {
			t.Fatalf("temporary outage discarded persisted context: tabs=%+v err=%v", tabs, err)
		}
		if s.sessionHosts["workspace-1:agent-1"] == nil {
			t.Fatal("temporary outage removed the saved-context host for a fresh fallback")
		}
	}
	if fetches.Load() != 1 || keys.Load() != 2 {
		t.Fatalf("HTTP retry replayed snapshot or credential loop: snapshots=%d keys=%d", fetches.Load(), keys.Load())
	}
	s.shutdownReporter("workspace-1")
}
