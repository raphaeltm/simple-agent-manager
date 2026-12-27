package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

// TestStandaloneServerKeepsTheNodeCredentialOffDisk guards the property that keeps a
// stored workspace token unreadable to the coding agent in standalone mode (Instant and
// own-machine slots): the agent runs as the same user, so any file holding the node
// credential, or the key derived from it (persistence.Store.SetCallbackTokenEncryptionSecret),
// would hand it the credential. The server starts through New in standalone mode,
// persists a workspace with its own callback token, stops, and then every file it can
// have written is searched for the credential and for the derived key in raw, hex and
// base64 form.
func TestStandaloneServerKeepsTheNodeCredentialOffDisk(t *testing.T) {
	const nodeCredential = "node-credential-that-must-never-reach-disk-0123456789"
	const workspaceCredential = "workspace-credential-stored-encrypted-0123456789"

	root := t.TempDir()
	home := filepath.Join(root, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)

	srv := newWorkspaceBuildQueueDepthTestServer(t, "node-1", 1, func(cfg *config.Config) {
		cfg.Role = config.RoleStandalone
		cfg.WorkspaceID = "ws-1"
		cfg.CallbackToken = nodeCredential
		cfg.WorkspaceDir = filepath.Join(root, "workspace")
		cfg.PersistenceDBPath = filepath.Join(root, "state", "persistence.db")
		cfg.ErrorReportDBPath = filepath.Join(root, "state", "errors.db")
		cfg.ErrorReportSpoolDir = filepath.Join(root, "state", "error-spool")
		cfg.EventStoreDBPath = filepath.Join(root, "state", "events.db")
		cfg.MetricsDBPath = filepath.Join(root, "state", "metrics.db")
		cfg.ResourceHistorySpoolDir = filepath.Join(root, "state", "resource-spool")
		cfg.BootstrapStatePath = filepath.Join(root, "state", "bootstrap.json")
		cfg.DeployBaseDir = filepath.Join(root, "deploy")
		cfg.DevcontainerCacheDir = filepath.Join(root, "devcontainer-cache")
	})

	runtime := &WorkspaceRuntime{ID: "ws-1", Status: "running", CallbackToken: workspaceCredential}
	if err := srv.writeWorkspaceMetadata(runtime); err != nil {
		t.Fatalf("persist workspace: %v", err)
	}
	// Liveness: the workspace token really was written and reads back, so a store that
	// silently wrote nothing cannot pass the search below.
	stored, err := srv.store.GetWorkspaceMetadata("ws-1")
	if err != nil || stored == nil || stored.CallbackToken != workspaceCredential {
		t.Fatalf("workspace metadata did not round-trip: %v", err)
	}
	if err := srv.store.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}

	key := sha256.Sum256([]byte(nodeCredential))
	needles := map[string][]byte{
		"node credential":         []byte(nodeCredential),
		"derived key (raw)":       key[:],
		"derived key (hex)":       []byte(hex.EncodeToString(key[:])),
		"derived key (base64)":    []byte(base64.StdEncoding.EncodeToString(key[:])),
		"derived key (base64url)": []byte(base64.RawURLEncoding.EncodeToString(key[:])),
		"workspace credential":    []byte(workspaceCredential),
	}

	searched := 0
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() || !d.Type().IsRegular() {
			return walkErr
		}
		content, readErr := os.ReadFile(path)
		if errors.Is(readErr, fs.ErrNotExist) {
			return nil // a SQLite side file removed as its database closed
		}
		if readErr != nil {
			return readErr
		}
		searched++
		for name, needle := range needles {
			if bytes.Contains(content, needle) {
				t.Errorf("%s found in %s", name, path)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if searched == 0 {
		t.Fatal("no files were written; the search proved nothing")
	}
}
