package server

import (
	"context"
	"fmt"
	"path/filepath"
	"reflect"
	"sync"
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
			copies := reflect.ValueOf(srv.acpConfig.AgentCopies).Elem()
			lifecycle := *(*context.Context)(unsafe.Pointer(copies.FieldByName("lifecycle").UnsafeAddr()))
			preparations := (*sync.WaitGroup)(unsafe.Pointer(copies.FieldByName("preparations").UnsafeAddr()))
			preparations.Add(1) // one that is still removing its container
			if lifecycle.Err() != nil {
				t.Error("preparing copies ended before the server stopped")
			}
			// The rest of the shutdown may take all the time it has: preparing ends before it.
			srv.sessionHostMu.Lock()
			stopped := make(chan struct{})
			go func() { stop(); close(stopped) }()
			select {
			case <-lifecycle.Done():
			case <-time.After(5 * time.Second):
				t.Error("preparing copies goes on while the server stops")
			}
			srv.sessionHostMu.Unlock()
			select {
			case <-stopped:
				t.Error("the server did not wait for the container to be removed")
			case <-time.After(300 * time.Millisecond):
			}
			preparations.Done()
			<-stopped
		}
	}
}
