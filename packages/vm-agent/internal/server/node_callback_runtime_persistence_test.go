package server

import (
	"github.com/workspace/vm-agent/internal/config"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestNodeCredentialPersistenceRespectsRuntimeBoundary(t *testing.T) {
	for _, role := range []string{config.RoleWorkspace, config.RoleDeployment, config.RoleStandalone} {
		t.Run(role, func(t *testing.T) {
			fx := newDiagnosticAuthFixture(t)
			defer fx.stop()
			old := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(time.Hour))
			fresh := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(2*time.Hour))
			path := filepath.Join(t.TempDir(), "callback-token")
			s := newWorkspaceBuildQueueDepthTestServer(t, diagnosticAuthNodeID, 1, func(c *config.Config) { c.Role = role; c.CallbackToken = old; c.CallbackTokenFile = path })
			s.jwtValidator = fx.server.jwtValidator
			if err := s.refreshNodeCallbackToken(old, 0, fresh); err != nil {
				t.Fatal(err)
			}
			_, tokenErr := os.Stat(path)
			_, keyErr := os.Stat(s.config.PersistenceDBPath + ".callback-key")
			if role == config.RoleStandalone {
				// Instant and own-machine slots run coding processes as the server UID.
				if !os.IsNotExist(tokenErr) || !os.IsNotExist(keyErr) {
					t.Fatal("standalone exposed host node key or callback identity on disk")
				}
			} else if tokenErr != nil || keyErr != nil {
				t.Fatal("managed VM did not persist callback identity and stable encryption key")
			}
		})
	}
}
