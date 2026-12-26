package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/workspace/vm-agent/internal/messagereport"
)

// On a person's own machine the chat's files are still there after it slept. They are newer than the
// backup, which must then not be fetched, let alone unpacked over them.
func TestAWakeWithKeptFilesLeavesThemAlone(t *testing.T) {
	for name, download := range map[string]map[string]string{
		"with uncommitted work": {"home": "/home", "wip": "/wip"},
		"without":               {}, // the restore then only sets the repository to the saved commit
	} {
		for _, kept := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s, kept=%t", name, kept), func(t *testing.T) { wakeWithBackup(t, kept, download) })
		}
	}
}

func wakeWithBackup(t *testing.T, kept bool, download map[string]string) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	checkout, _ := initSnapshotRemoteRepo(t)
	commit := gitOutput(t, checkout, "rev-parse", "HEAD")
	mustWriteSnapshotFile(t, checkout, "README.md", "newer than the backup")
	var downloads atomic.Int32
	var s *Server
	s, restoreRequest := newStandaloneRestoreHandlerServer(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/session-snapshot/restore"):
			// Fences the agent's start: this is about the files, which come before it.
			s.markEvictionFinalizing("ws")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"available": true, "baseCommit": commit,
				"manifest": map[string]any{"agentType": "claude-code", "acpSessionId": "saved", "artifacts": map[string]any{"home": map[string]any{}}},
				"download": download,
			})
		case r.URL.Path == "/home", r.URL.Path == "/wip":
			downloads.Add(1)
			_, _ = w.Write([]byte("not an archive"))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})
	s.config.WorkspaceFilesKept = kept
	s.workspaces["ws"].WorkspaceDir, s.workspaces["ws"].ContainerWorkDir = checkout, checkout
	rec := httptest.NewRecorder()
	s.handleRestoreAgentSession(rec, restoreRequest(context.Background()))
	var got struct {
		Message       string                `json:"message"`
		RestoredParts restoredSnapshotParts `json:"restoredParts"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("%v: %s", err, rec.Body)
	}
	broken := !kept && download["home"] != "" // the backup served here cannot be unpacked
	if want := (restoredSnapshotParts{Home: !broken, Repository: !broken}); got.RestoredParts != want || (downloads.Load() > 0) != broken {
		t.Errorf("%s after %d downloads", rec.Body, downloads.Load())
	}
	raw, _ := os.ReadFile(filepath.Join(checkout, "README.md"))
	if untouched := string(raw) == "newer than the backup"; untouched != (kept || broken) {
		t.Errorf("the file is now %q", raw)
	}
}

// The agent resumes its saved conversation. With the chat's own files here, nothing the backup left
// out is missing, and neither the person nor the agent may be told that something is.
func TestAWakeWithKeptFilesIsComplete(t *testing.T) {
	for kept, want := range map[bool]string{true: "none", false: "wip-skipped"} {
		f := newInstantStartupFixture(t, instantStartupScenario{handleExtra: func(w http.ResponseWriter, r *http.Request) bool {
			if !strings.HasSuffix(r.URL.Path, "/session-snapshot/restore") {
				return false
			}
			_, _ = w.Write([]byte(`{"available":true,"status":"available","degradation":"wip-skipped","manifest":{"leftOut":[{"path":"~/big","reason":"too-large"}],"leftOutCount":1,"agentType":"openai-codex","acpSessionId":"saved-acp","degradation":"wip-skipped","artifacts":{"home":{}}}}`))
			return true
		}})
		s := f.server
		s.messageReporters = make(map[string]*messagereport.Reporter)
		s.acpConfig.ProcessLauncher = hostRestoreAdmissionLauncher{}
		s.config.WorkspaceFilesKept = kept
		runtime := s.workspaces["workspace-1"]
		runtime.Repository, runtime.ProjectID, runtime.ChatSessionID = "", "project", "chat-1"
		runtime.WorkspaceDir = filepath.Join(t.TempDir(), "repo")
		runtime.ContainerWorkDir = runtime.WorkspaceDir
		s.config.WorkspaceDir, s.config.ContainerWorkDir = runtime.WorkspaceDir, runtime.WorkspaceDir
		if _, _, err := s.agentSessions.CreateRouted("workspace-1", "agent-1", "Asleep", "", "project", "chat-1"); err != nil {
			t.Fatal(err)
		}
		response := nodeManagementPOST(t, s, s.handleRestoreAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/restore", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "workspaceCallbackToken": "test-token"})
		var got struct{ Status, Degradation string }
		if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil || got.Status != "restored" || got.Degradation != want {
			t.Errorf("kept=%t: %s, %v", kept, response.Body, err)
		}
		if current, _ := s.agentSessions.Get("workspace-1", "agent-1"); current.AcpSessionID != "saved-acp" {
			t.Errorf("kept=%t: the agent goes on with %q, not its saved conversation", kept, current.AcpSessionID)
		}
		// Only whether there is a note for the agent matters here, so the host's own field is read.
		note := reflect.ValueOf(s.sessionHosts["workspace-1:agent-1"]).Elem().FieldByName("nextPromptNote").FieldByName("v")
		if note.IsNil() != kept {
			t.Errorf("kept=%t: the agent is told that files are gone, or not told: %t", kept, !note.IsNil())
		}
		s.shutdownReporter("workspace-1")
	}
}
