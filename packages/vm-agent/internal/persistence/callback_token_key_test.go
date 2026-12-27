package persistence

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPinnedCallbackEncryptionSurvivesCredentialRefreshAndReopen(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.db")
	keyPath := path + ".callback-key"
	store, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	// Model an existing managed node's encrypted metadata before its upgrade.
	if err := store.SetCallbackTokenEncryptionSecret("original-node-fixture"); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertWorkspaceMetadata(WorkspaceMetadata{WorkspaceID: "workspace-1", CallbackToken: "workspace-fixture"}); err != nil {
		t.Fatal(err)
	}
	if err := store.PinCallbackTokenEncryptionSecret("original-node-fixture", keyPath); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	for _, credential := range []string{"renewed-node-fixture", "repaired-node-fixture"} {
		store, err = Open(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := store.PinCallbackTokenEncryptionSecret(credential, keyPath); err != nil {
			t.Fatal(err)
		}
		got, err := store.GetWorkspaceMetadata("workspace-1")
		if err != nil || got.CallbackToken != "workspace-fixture" {
			t.Fatal("node credential replacement stranded workspace credential")
		}
		if err := store.Close(); err != nil {
			t.Fatal(err)
		}
	}
	info, err := os.Stat(keyPath)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("pinned key is not private")
	}
	data, _ := os.ReadFile(keyPath)
	if len(data) != 32 || string(data) == "original-node-fixture" {
		t.Fatal("key file stored bearer material")
	}
}

func TestPinnedCallbackKeyRejectsUnsafeExistingFile(t *testing.T) {
	for _, kind := range []string{"invalid length", "public mode", "symlink"} {
		t.Run(kind, func(t *testing.T) {
			dir := t.TempDir()
			store, err := Open(filepath.Join(dir, "state.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			path := filepath.Join(dir, "key")
			switch kind {
			case "invalid length":
				err = os.WriteFile(path, []byte("invalid"), 0600)
			case "public mode":
				err = os.WriteFile(path, make([]byte, 32), 0644)
			case "symlink":
				target := filepath.Join(dir, "other")
				if err = os.WriteFile(target, make([]byte, 32), 0600); err == nil {
					err = os.Symlink(target, path)
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := store.PinCallbackTokenEncryptionSecret("fixture", path); err == nil {
				t.Fatal("unsafe key accepted")
			}
		})
	}
}

func TestPinnedCallbackKeyMissingOrChangedFailsVisibly(t *testing.T) {
	for _, kind := range []string{"missing", "unreadable", "changed"} {
		t.Run(kind, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "state.db")
			keyPath := path + ".callback-key"
			store, err := Open(path)
			if err != nil {
				t.Fatal(err)
			}
			if err := store.PinCallbackTokenEncryptionSecret("original-node", keyPath); err != nil {
				t.Fatal(err)
			}
			if err := store.Close(); err != nil {
				t.Fatal(err)
			}
			switch kind {
			case "missing":
				err = os.Remove(keyPath)
			case "unreadable":
				err = os.Chmod(keyPath, 0000)
			case "changed":
				err = os.WriteFile(keyPath, make([]byte, 32), 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			store, err = Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer store.Close()
			if err := store.PinCallbackTokenEncryptionSecret("new-node", keyPath); err == nil {
				t.Fatal("lost or changed key was silently regenerated")
			}
		})
	}
}
