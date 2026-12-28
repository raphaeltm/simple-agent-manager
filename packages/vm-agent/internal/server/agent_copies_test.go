package server

import (
	"context"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"
	"time"
	"unsafe"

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
			AgentCopyDir: filepath.Join(dir, "agent-copies"), AgentCopyPrepareTimeout: 3, AgentCopyInstallTimeout: 2, AgentCopyMinFreeBytes: 1,
		})
		if err != nil {
			t.Fatalf("role %q: %v", role, err)
		}
		stop := func() {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			_ = srv.Stop(ctx)
		}
		t.Cleanup(stop)
		if got := srv.acpConfig.AgentCopies != nil; got != want {
			t.Errorf("role %q: keeps copies = %v, want %v", role, got, want)
		}
		if want {
			settings := fmt.Sprintf("%+v", reflect.ValueOf(srv.acpConfig.AgentCopies).Elem().FieldByName("cfg"))
			if expected := fmt.Sprintf("{Dir:%s/agent-copies PrepareTimeout:3 InstallTimeout:2 MinFreeBytes:1}", dir); settings != expected {
				t.Errorf("settings %s, want %s", settings, expected)
			}
			field := reflect.ValueOf(srv.acpConfig.AgentCopies).Elem().FieldByName("lifecycle")
			lifecycle := *(*context.Context)(unsafe.Pointer(field.UnsafeAddr()))
			if lifecycle.Err() != nil {
				t.Error("preparing copies ended before the server stopped")
			}
			stop()
			if lifecycle.Err() == nil {
				t.Error("preparing copies goes on after the server stopped")
			}
		}
	}
}
