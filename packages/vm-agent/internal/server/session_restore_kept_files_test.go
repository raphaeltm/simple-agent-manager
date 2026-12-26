package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// On a person's own machine the chat's files are still there after it slept. They are newer than the
// backup, which must then not be fetched, let alone unpacked over them.
func TestAWakeWithKeptFilesLeavesThemAlone(t *testing.T) {
	for _, kept := range []bool{true, false} {
		home := t.TempDir()
		t.Setenv("HOME", home)
		checkout, _ := initSnapshotRemoteRepo(t)
		mustWriteSnapshotFile(t, checkout, "README.md", "newer than the backup")
		var downloads atomic.Int32
		var s *Server
		s, restoreRequest := newStandaloneRestoreHandlerServer(t, func(w http.ResponseWriter, r *http.Request) {
			switch {
			case strings.HasSuffix(r.URL.Path, "/session-snapshot/restore"):
				// Fences the agent's start: this is about the files, which come before it.
				s.markEvictionFinalizing("ws")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"available": true, "baseCommit": "0123456789012345678901234567890123456789",
					"manifest": map[string]any{"agentType": "claude-code", "acpSessionId": "saved", "artifacts": map[string]any{"home": map[string]any{}}},
					"download": map[string]string{"home": "/home", "wip": "/wip"},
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
		if want := (restoredSnapshotParts{Home: kept, Repository: kept}); got.RestoredParts != want || (downloads.Load() == 0) != kept {
			t.Errorf("kept=%t: %s after %d downloads", kept, rec.Body, downloads.Load())
		}
		if raw, _ := os.ReadFile(filepath.Join(checkout, "README.md")); string(raw) != "newer than the backup" {
			t.Errorf("kept=%t: the file is now %q", kept, raw)
		}
	}
}
