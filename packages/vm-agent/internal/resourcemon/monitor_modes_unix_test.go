//go:build unix

package resourcemon

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// The metrics database and its side files must be created owner-only even
// when the process umask would leave them readable by others.
func TestNew_CreatesDatabaseAndSideFilesOwnerOnly(t *testing.T) {
	old := syscall.Umask(0o022)
	t.Cleanup(func() { syscall.Umask(old) })

	path := filepath.Join(t.TempDir(), "metrics.db")
	m, err := New(path, time.Hour)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = m.Close() })
	if _, err := m.db.Exec(`INSERT INTO resource_snapshots (timestamp, num_cpu) VALUES (?, 1)`, "2026-12-29T00:00:00Z"); err != nil {
		t.Fatalf("write: %v", err)
	}
	var n int
	if err := m.db.QueryRow(`SELECT COUNT(*) FROM resource_snapshots WHERE timestamp = ?`, "2026-12-29T00:00:00Z").Scan(&n); err != nil || n != 1 {
		t.Fatalf("stored row not read back: %v %d", err, n)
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
