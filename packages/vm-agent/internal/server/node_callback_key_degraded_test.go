package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Known interim state (idea 01MAV1136B9PJ78QZBENK857EP): fresh workspace
// credentials cannot be persisted until the original paired key is restored.
func TestNodeKeyLossKnownInterimStateKeepsManagementAndReportingAvailable(t *testing.T) {
	for _, loss := range []string{"missing", "mismatched"} {
		t.Run(loss, func(t *testing.T) {
			fx := newDiagnosticAuthFixture(t)
			defer fx.stop()
			dir := t.TempDir()
			dbPath := filepath.Join(dir, "state.db")
			keyPath := dbPath + ".callback-key"
			old := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(time.Hour))
			fresh := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(2*time.Hour))
			store, err := persistence.Open(dbPath)
			if err != nil {
				t.Fatal(err)
			}
			if err = store.PinCallbackTokenEncryptionSecret(old, keyPath); err != nil {
				t.Fatal(err)
			}
			if err = store.UpsertWorkspaceMetadata(persistence.WorkspaceMetadata{WorkspaceID: "affected", CallbackToken: "workspace-fixture"}); err != nil {
				t.Fatal(err)
			}
			_ = store.Close()
			raw, err := sql.Open("sqlite", dbPath)
			if err != nil {
				t.Fatal(err)
			}
			defer raw.Close()
			var before string
			if err = raw.QueryRow("SELECT callback_token FROM workspace_metadata WHERE workspace_id='affected'").Scan(&before); err != nil {
				t.Fatal(err)
			}
			if loss == "missing" {
				err = os.Remove(keyPath)
			} else {
				wrong := sha256.Sum256([]byte("wrong-key-fixture"))
				err = os.WriteFile(keyPath, wrong[:], 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			var incidents atomic.Int32
			cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/errors") {
					var body map[string]any
					_ = json.NewDecoder(r.Body).Decode(&body)
					serialized, _ := json.Marshal(body)
					if strings.Contains(string(serialized), "persistence.callback_key_unavailable") && strings.Contains(string(serialized), "replace the node") {
						incidents.Add(1)
					}
					w.WriteHeader(http.StatusNoContent)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"status":"running"}`))
			}))
			defer cp.Close()
			jwks := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write(buildServerTestJWKSJSON(&fx.signingKey.PublicKey))
			}))
			defer jwks.Close()
			tokenPath := filepath.Join(dir, "callback-token")
			s := newWorkspaceBuildQueueDepthTestServer(t, diagnosticAuthNodeID, 1, func(c *config.Config) {
				c.CallbackToken = old
				c.CallbackTokenFile = tokenPath
				c.PersistenceDBPath = dbPath
				c.WorkspaceID = "affected"
				c.ControlPlaneURL = cp.URL
				c.JWKSEndpoint = jwks.URL
				c.ErrorReportFlushInterval = 5 * time.Millisecond
			})
			if err := s.BootstrapWorkspace(context.Background(), s.config, nil); err != nil {
				t.Fatal("degraded bootstrap would terminate the workspace-mode process")
			}
			s.errorReporter.Start()
			mux := http.NewServeMux()
			s.setupRoutes(mux)
			result := httptest.NewRecorder()
			mux.ServeHTTP(result, callbackRepairRequest(fx.nodeToken, fresh))
			if result.Code != 200 {
				t.Fatalf("management unavailable: %d", result.Code)
			}
			if !s.sendNodeHeartbeat() {
				t.Fatal("degraded server cannot report")
			}
			waitFor(t, func() bool { return incidents.Load() > 0 }, "degraded node incident did not reach control-plane error endpoint")
			if _, err = s.store.GetWorkspaceMetadata("affected"); !errors.Is(err, persistence.ErrCallbackEncryptionUnavailable) {
				t.Fatal("unreadable workspace credentials were admitted")
			}
			if err = s.store.UpsertWorkspaceMetadata(persistence.WorkspaceMetadata{WorkspaceID: "affected"}); !errors.Is(err, persistence.ErrCallbackEncryptionUnavailable) {
				t.Fatal("empty-token write could erase recovery data")
			}
			var after string
			if err = raw.QueryRow("SELECT callback_token FROM workspace_metadata WHERE workspace_id='affected'").Scan(&after); err != nil || after != before {
				t.Fatal("unreadable ciphertext changed")
			}
			if runtime, _ := s.getWorkspaceRuntime("affected"); runtime == nil || !runtime.MetadataUnavailable || runtime.CallbackToken != "" {
				t.Fatal("boot workspace was not fenced")
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			_ = s.Stop(ctx)
			// Operator restores the exact original key, never the refreshed token's key.
			original := sha256.Sum256([]byte(old))
			if err = os.WriteFile(keyPath, original[:], 0600); err != nil {
				t.Fatal(err)
			}
			reopened := newWorkspaceBuildQueueDepthTestServer(t, diagnosticAuthNodeID, 1, func(c *config.Config) {
				c.CallbackToken = fresh
				c.CallbackTokenFile = tokenPath
				c.PersistenceDBPath = dbPath
			})
			meta, err := reopened.store.GetWorkspaceMetadata("affected")
			if err != nil || meta == nil || meta.CallbackToken != "workspace-fixture" {
				t.Fatal("paired-key restoration failed to recover ciphertext")
			}
		})
	}
}

func TestNodeKeyFailureKnownInterimStateFencesMissingBootMetadata(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "state.db")
	// A non-regular key path makes first-start pinning unavailable before a
	// workspace metadata row exists. Never run bootstrap in this state.
	if err := os.Mkdir(dbPath+".callback-key", 0700); err != nil {
		t.Fatal(err)
	}
	s := newWorkspaceBuildQueueDepthTestServer(t, "node-1", 1, func(c *config.Config) {
		c.CallbackToken = "original-fixture"
		c.CallbackTokenFile = filepath.Join(dir, "callback-token")
		c.PersistenceDBPath = dbPath
		c.WorkspaceID = "no-row"
	})
	runtime, _ := s.getWorkspaceRuntime("no-row")
	if runtime == nil || !runtime.MetadataUnavailable || runtime.CallbackToken != "" {
		t.Fatal("missing boot row bypassed the degraded credential fence")
	}
	if err := s.BootstrapWorkspace(context.Background(), s.config, nil); err != nil {
		t.Fatal("known degraded bootstrap would exit the process")
	}
}
