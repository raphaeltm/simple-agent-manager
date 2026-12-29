package server

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The wake applies the save limit the control plane sends with the save, not the agent's own
// fallback: a save made under a larger limit arrives with its size, and a download above the
// limit that came with it is refused. Driven through the restore request, so the limit is the one
// the wake itself reads.
func TestAWakeAppliesTheSaveLimitItWasSent(t *testing.T) {
	const saved = 2 * testMiB
	for name, tc := range map[string]struct {
		limit    int64
		restored bool
	}{
		"a limit below the save": {testMiB, false},
		"a limit above the save": {4 * testMiB, true}, // control: the same save, and it fits
	} {
		t.Run(name, func(t *testing.T) {
			checkout, _ := initSnapshotRemoteRepo(t)
			commit := gitOutput(t, checkout, "rev-parse", "HEAD")
			notes := incompressible(1, saved)
			var backup bytes.Buffer
			tw := tar.NewWriter(&backup)
			writeTarFile(t, tw, "notes.bin", notes)
			if err := tw.Close(); err != nil {
				t.Fatal(err)
			}
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("GIT_CONFIG_GLOBAL", filepath.Join(home, ".gitconfig"))
			var s *Server
			s, restoreRequest := newStandaloneRestoreHandlerServer(t, func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/session-snapshot/restore"):
					s.markEvictionFinalizing("ws") // fences the agent's start, which comes later
					_ = json.NewEncoder(w).Encode(map[string]any{
						"available": true, "baseCommit": commit,
						"manifest": map[string]any{"agentType": "claude-code", "acpSessionId": "saved", "artifacts": map[string]any{"home": map[string]any{}}},
						// The per-file limit is above the file in both cases: only the save limit differs.
						"config":   map[string]any{"totalBudgetBytes": tc.limit, "entryThresholdBytes": 8 * testMiB},
						"download": map[string]string{"home": "/home"},
					})
				case r.URL.Path == "/home":
					_, _ = w.Write(backup.Bytes())
				default:
					_, _ = w.Write([]byte(`{}`))
				}
			})
			runtime := s.workspaces["ws"]
			runtime.WorkspaceDir, runtime.ContainerWorkDir = checkout, checkout
			rec := httptest.NewRecorder()
			s.handleRestoreAgentSession(rec, restoreRequest(context.Background()))
			var got struct {
				RestoredParts restoredSnapshotParts `json:"restoredParts"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
				t.Fatalf("%v: %s", err, rec.Body)
			}
			if got.RestoredParts.Home != tc.restored {
				t.Errorf("home restored = %t, want %t: %s", got.RestoredParts.Home, tc.restored, rec.Body)
			}
			raw, err := os.ReadFile(filepath.Join(home, "notes.bin"))
			if restored := err == nil && string(raw) == notes; restored != tc.restored {
				t.Errorf("the saved file is back = %t (%v), want %t", restored, err, tc.restored)
			}
		})
	}
}
