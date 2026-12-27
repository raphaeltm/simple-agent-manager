package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
)

// With SAM_LEGACY_PERSISTENCE_WRITER this uses the actual August persistence
// package compiled at8fb41939e; the default fixture exercises its unchanged
// pre-pin API so this remains a normal CI regression as well.
func TestNodeRepairPreservesLegacyWorkspaceCredentialsAcrossRestart(t *testing.T) {
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "state.db")
	tokenPath := filepath.Join(dir, "callback-token")
	old := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(-time.Hour))
	fresh := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(time.Hour))
	if err := os.WriteFile(tokenPath, []byte(old), 0600); err != nil {
		t.Fatal(err)
	}
	if writer := os.Getenv("SAM_LEGACY_PERSISTENCE_WRITER"); writer != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, writer)
		command.Env = append(os.Environ(), "SAM_LEGACY_STATE_PATH="+dbPath, "SAM_LEGACY_NODE_CALLBACK="+old)
		if err := command.Run(); err != nil {
			t.Fatal("historical persistence writer failed")
		}
		t.Log("Historical August persistence package wrote the legacy fixture")
	} else {
		store, err := persistence.Open(dbPath)
		if err != nil {
			t.Fatal(err)
		}
		if err := store.SetCallbackTokenEncryptionSecret(old); err != nil {
			t.Fatal(err)
		}
		if err := store.UpsertWorkspaceMetadata(persistence.WorkspaceMetadata{WorkspaceID: "legacy-workspace", CallbackToken: "workspace-fixture"}); err != nil {
			t.Fatal(err)
		}
		if err := store.Close(); err != nil {
			t.Fatal(err)
		}
	}
	jwks := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(buildServerTestJWKSJSON(&fx.signingKey.PublicKey))
	}))
	defer jwks.Close()
	newAgent := func(token string) *Server {
		return newWorkspaceBuildQueueDepthTestServer(t, diagnosticAuthNodeID, 1, func(cfg *config.Config) {
			cfg.Role = config.RoleDeployment
			cfg.CallbackToken = token
			cfg.CallbackTokenFile = tokenPath
			cfg.PersistenceDBPath = dbPath
			cfg.JWKSEndpoint = jwks.URL
		})
	}
	assertCredential := func(s *Server) {
		meta, err := s.store.GetWorkspaceMetadata("legacy-workspace")
		if err != nil || meta == nil || meta.CallbackToken != "workspace-fixture" {
			t.Fatal("workspace credential could not be decrypted")
		}
	}
	first := newAgent(old)
	assertCredential(first)
	first.callbacksTerminal.Store(true)
	result := httptest.NewRecorder()
	first.handleRepairCallbacks(result, callbackRepairRequest(fx.nodeToken, fresh))
	if result.Code != 200 {
		t.Fatalf("repair status %d", result.Code)
	}
	assertCredential(first)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := first.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	// The real reload path must select the repaired file over the stale env value.
	t.Setenv("CONTROL_PLANE_URL", "http://localhost:8787")
	t.Setenv("NODE_ID", diagnosticAuthNodeID)
	t.Setenv("CALLBACK_TOKEN_FILE", tokenPath)
	t.Setenv("CALLBACK_TOKEN", old)
	loaded, err := config.Load()
	if err != nil {
		t.Fatal("configuration reload failed")
	}
	if loaded.CallbackToken != fresh {
		t.Fatal("restart reloaded the provisioning credential")
	}
	second := newAgent(loaded.CallbackToken)
	assertCredential(second)
}
