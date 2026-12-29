//go:build unix

package eventstore

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// The event database and its side files must be created owner-only even when
// the process umask would leave them readable by others.
func TestNew_CreatesDatabaseAndSideFilesOwnerOnly(t *testing.T) {
	old := syscall.Umask(0o022)
	t.Cleanup(func() { syscall.Umask(old) })

	path := filepath.Join(t.TempDir(), "events.db")
	s, err := New(path)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	s.Append(EventRecord{ID: "m1", Type: "modes", Level: "info", Message: "x", CreatedAt: time.Now().UTC().Format(time.RFC3339)})

	got, err := s.ListByTypePrefix("modes", 0)
	if err != nil || len(got) != 1 {
		t.Fatalf("stored event not read back: %v %+v", err, got)
	}
	for _, name := range []string{path, path + "-wal", path + "-shm"} {
		info, err := os.Stat(name)
		if err != nil {
			t.Fatalf("stat %s: %v", filepath.Base(name), err)
		}
		if mode := info.Mode().Perm(); mode != 0o600 {
			t.Errorf("%s mode = %04o, want 0600", filepath.Base(name), mode)
		}
	}
}
