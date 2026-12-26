package bootstrap

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/cache"
	"github.com/workspace/vm-agent/internal/config"
)

func TestPrepareWorkspaceEmitsCacheTimingOutcome(t *testing.T) {
	for _, terminal := range []string{"completed", "failed"} {
		t.Run(terminal, func(t *testing.T) {
			bin := t.TempDir()
			for _, name := range []string{"devcontainer", "docker"} {
				if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\nexit 0\n"), 0755); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, ".devcontainer.json"), []byte(`{"image":"test-image"}`), 0600); err != nil {
				t.Fatal(err)
			}
			cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if strings.HasSuffix(r.URL.Path, "/devcontainer-cache/download-url") {
					if terminal == "failed" { // A cache failure is non-fatal.
						w.WriteHeader(http.StatusInternalServerError)
						return
					}
					_, _ = w.Write([]byte(`{"enabled":true,"download":null}`))
					return
				}
				_, _ = w.Write([]byte(`{"status":"running"}`))
			}))
			defer cp.Close()
			cfg := &config.Config{WorkspaceID: "ws-cache-timing", NodeID: "node-1", ControlPlaneURL: cp.URL, CallbackToken: "callback", WorkspaceDir: dir}
			store := cache.NewStore(cache.Options{
				ControlPlaneURL: cp.URL,
				NodeID:          "node-1",
				NodeToken:       func() string { return "node-token" },
				Dir:             t.TempDir(),
			})
			reporter := bootlog.New("", cfg.WorkspaceID)
			var statuses []string
			reporter.SetPhaseObserver(func(phase, status string) {
				if phase == "devcontainer_cache" {
					statuses = append(statuses, status)
				}
			})
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if _, err := PrepareWorkspace(ctx, cfg, ProvisionState{DevcontainerCache: store}, reporter); err != nil {
				t.Fatal(err)
			}
			if len(statuses) != 2 || statuses[0] != "started" || statuses[1] != terminal {
				t.Fatalf("cache timing must finish on %s: %v", terminal, statuses)
			}
		})
	}
}
