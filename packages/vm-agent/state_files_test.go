package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

// The agent's start secures the folder its state store is in and both spool folders.
func TestSecureStateFiles_UsesTheConfiguredFolders(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "vm-agent")
	cfg := &config.Config{
		PersistenceDBPath:       filepath.Join(dir, "state.db"),
		ResourceHistorySpoolDir: filepath.Join(dir, "resource-history"),
		ErrorReportSpoolDir:     filepath.Join(dir, "diagnostic-incidents"),
	}
	for _, d := range []string{dir, cfg.ResourceHistorySpoolDir, cfg.ErrorReportSpoolDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(cfg.PersistenceDBPath, nil, 0o644); err != nil {
		t.Fatal(err)
	}

	secureStateFiles(cfg)

	for path, want := range map[string]os.FileMode{
		dir: 0o711, cfg.PersistenceDBPath: 0o600, cfg.ResourceHistorySpoolDir: 0o700, cfg.ErrorReportSpoolDir: 0o700,
	} {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if got := info.Mode().Perm(); got != want {
			t.Errorf("%s mode = %04o, want %04o", path, got, want)
		}
	}
}
