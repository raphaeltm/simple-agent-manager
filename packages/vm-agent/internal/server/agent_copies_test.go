package server

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// Session hosts keep copies of installed agents only where they install into containers: on a rented
// VM. An Instant container and an own machine install in place.
func TestNewServerKeepsAgentCopiesOnRentedVMsOnly(t *testing.T) {
	_, jwksURL := startWorkspaceCreateJWKSServer(t)
	for role, want := range map[string]bool{"": true, config.RoleStandalone: false} {
		dir := t.TempDir()
		srv, err := New(&config.Config{
			NodeID: "node-agent-copies", Role: role, ControlPlaneURL: "https://api.example.com",
			JWKSEndpoint: jwksURL, JWTIssuer: "test-issuer", JWTAudience: "workspace-terminal",
			CookieName: "vm_session", SessionTTL: time.Hour, SessionCleanupInterval: time.Hour, SessionMaxCount: 10,
			WorkspaceDir:        dir,
			PersistenceDBPath:   filepath.Join(dir, "persistence.db"),
			ErrorReportDBPath:   filepath.Join(dir, "errors.db"),
			ErrorReportSpoolDir: filepath.Join(dir, "error-spool"),
			EventStoreDBPath:    filepath.Join(dir, "events.db"),
			MetricsDBPath:       filepath.Join(dir, "metrics.db"),
			MetricsInterval:     time.Hour, HTTPCallbackTimeout: time.Second, WorkspaceBuildQueueDepth: 1,
			AgentCopyDir: filepath.Join(dir, "agent-copies"),
		})
		if err != nil {
			t.Fatalf("role %q: %v", role, err)
		}
		t.Cleanup(func() {
			if srv.resourceMonitor != nil {
				_ = srv.resourceMonitor.Close()
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			_ = srv.Stop(ctx)
		})
		if got := srv.acpConfig.AgentCopies != nil; got != want {
			t.Errorf("role %q: keeps copies = %v, want %v", role, got, want)
		}
	}
}
