package statefiles

import (
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	_ "modernc.org/sqlite"
)

func mode(t *testing.T, path string) os.FileMode {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode().Perm()
}

func write(t *testing.T, path string, perm os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte("x"), perm); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, perm); err != nil {
		t.Fatal(err)
	}
}

func withUmask(t *testing.T, mask int) {
	t.Helper()
	old := syscall.Umask(mask)
	t.Cleanup(func() { syscall.Umask(old) })
}

// SQLite gives the side files it creates later the database file's mode, so a database prepared
// 0600 never gets readable side files, under the usual umask.
func TestPrepareSQLite_SideFilesSQLiteCreatesLaterArePrivate(t *testing.T) {
	withUmask(t, 0o022)
	path := filepath.Join(t.TempDir(), "state.db")
	if err := PrepareSQLite(path); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+path+"?cache=shared&mode=rwc&_journal_mode=WAL")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`PRAGMA journal_mode=WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('a')`); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"", "-wal", "-shm"} {
		if got := mode(t, path+name); got != 0o600 {
			t.Errorf("state.db%s mode = %04o, want 0600", name, got)
		}
	}
}

func TestPrepareSQLite_TightensWhatAnEarlierRunLeft(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "messages-ws.db")
	for _, name := range []string{"", "-wal", "-shm", "-journal"} {
		write(t, path+name, 0o644)
	}
	if err := PrepareSQLite(path); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"", "-wal", "-shm", "-journal"} {
		if got := mode(t, path+name); got != 0o600 {
			t.Errorf("%s mode = %04o, want 0600", filepath.Base(path+name), got)
		}
	}
}

func TestPrepareSQLite_LeavesALinkAndMemoryAlone(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	write(t, target, 0o644)
	link := filepath.Join(dir, "state.db")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	// A link is not the agent's file to change; SQLite decides what to do with it.
	if err := PrepareSQLite(link); err != nil {
		t.Errorf("PrepareSQLite(link): %v", err)
	}
	if got := mode(t, target); got != 0o644 {
		t.Errorf("the link's target was changed: %04o", got)
	}
	for _, p := range []string{"", ":memory:"} {
		if err := PrepareSQLite(p); err != nil {
			t.Errorf("PrepareSQLite(%q): %v", p, err)
		}
	}
}

func TestSecure_FolderFilesAndPrivateTrees(t *testing.T) {
	base := t.TempDir()
	dir := filepath.Join(base, "vm-agent")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dir, "state.db"), 0o644)
	write(t, filepath.Join(dir, "state.db-wal"), 0o644)
	write(t, filepath.Join(dir, "bootstrap-state.json"), 0o600) // already private: unchanged
	spool := filepath.Join(dir, "resource-history")
	nested := filepath.Join(spool, "ws-1")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(nested, "chunk"), 0o644)
	// A folder another account must pass through, owned by its own code: left alone.
	cache := filepath.Join(dir, "devcontainer-cache")
	if err := os.Mkdir(cache, 0o710); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(cache, 0o710); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(base, "outside")
	write(t, outside, 0o644)
	if err := os.Symlink(outside, filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}

	if err := Secure(dir, spool); err != nil {
		t.Fatalf("Secure: %v", err)
	}
	want := map[string]os.FileMode{
		dir:                                0o711,
		filepath.Join(dir, "state.db"):     0o600,
		filepath.Join(dir, "state.db-wal"): 0o600,
		filepath.Join(dir, "bootstrap-state.json"): 0o600,
		spool:                          0o700,
		nested:                         0o700,
		filepath.Join(nested, "chunk"): 0o600,
		cache:                          0o710,
		outside:                        0o644,
	}
	for path, m := range want {
		if got := mode(t, path); got != m {
			t.Errorf("%s mode = %04o, want %04o", path, got, m)
		}
	}
}

func TestSecure_NeverLoosens(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dir, "state.db"), 0o400)
	if err := Secure(dir); err != nil {
		t.Fatal(err)
	}
	if got := mode(t, dir); got != 0o700 {
		t.Errorf("folder mode = %04o, want 0700", got)
	}
	if got := mode(t, filepath.Join(dir, "state.db")); got != 0o400 {
		t.Errorf("file mode = %04o, want 0400", got)
	}
}

// A state path configured into a shared folder must not make the agent change other accounts'
// files there.
func TestSecure_RefusesASharedFolder(t *testing.T) {
	shared := filepath.Join(t.TempDir(), "tmp")
	if err := os.Mkdir(shared, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(shared, 0o777|os.ModeSticky); err != nil {
		t.Fatal(err)
	}
	someone := filepath.Join(shared, "someone-elses")
	write(t, someone, 0o644)
	if err := Secure(shared); err == nil {
		t.Error("want an error for a sticky shared folder")
	}
	if got := mode(t, someone); got != 0o644 {
		t.Errorf("a file in the shared folder was changed: %04o", got)
	}
	if err := Secure("/"); err == nil {
		t.Error("want an error for /")
	}
	// A private folder pointed at a shared one is refused the same way.
	own := t.TempDir()
	if err := Secure(own, shared); err == nil {
		t.Error("want an error for a sticky shared private folder")
	}
	if got := mode(t, someone); got != 0o644 {
		t.Errorf("a file in the shared private folder was changed: %04o", got)
	}
}

func TestModes_ListsModesNotContents(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "state.db"), []byte("secret-content"), 0o600); err != nil {
		t.Fatal(err)
	}
	got := Modes(dir)
	if !strings.Contains(got, "state.db=0600") || strings.Contains(got, "secret-content") {
		t.Fatalf("Modes = %q", got)
	}
}
