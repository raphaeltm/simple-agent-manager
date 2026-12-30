//go:build linux

package server

import (
	"database/sql"
	"errors"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/eventstore"
	"github.com/workspace/vm-agent/internal/persistence"
	"github.com/workspace/vm-agent/internal/resourcemon"
)

// These tests read files as another account, which needs root. CI runs them as root in VM Agent
// Test, where SAM_REQUIRE_ROOT_TESTS=1 turns a skip into a failure.
func stateFilesNobody(t *testing.T) *user.User {
	t.Helper()
	if os.Geteuid() != 0 {
		if os.Getenv("SAM_REQUIRE_ROOT_TESTS") == "1" {
			t.Fatal("state file tests need root")
		}
		t.Skip("state file tests need root")
	}
	u, err := user.Lookup("nobody")
	if err != nil {
		t.Fatalf("look up nobody: %v", err)
	}
	// The agent runs under the usual umask; files SQLite creates would otherwise be 0644.
	old := syscall.Umask(0o022)
	t.Cleanup(func() { syscall.Umask(old) })
	return u
}

// stateFolder is /var/lib/vm-agent as cloud-init leaves it (mkdir -p: 0755), inside a folder
// other accounts can pass through.
func stateFolder(t *testing.T) string {
	t.Helper()
	base, err := os.MkdirTemp("", "sam-state-files-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	if err := os.Chmod(base, 0o755); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(base, "vm-agent")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func runAsNobody(t *testing.T, u *user.User, argv ...string) bool {
	t.Helper()
	uid, _ := strconv.Atoi(u.Uid)
	gid, _ := strconv.Atoi(u.Gid)
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = "/"
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid), Groups: []uint32{uint32(gid)}}}
	return cmd.Run() == nil
}

// startAgentStores does what an agent start does with the state folder: open the state store
// (openServerPersistence, which secures the folder first), the event and metrics stores (as
// server.New opens them, after the folder is secured) and a chat's message database
// (openSQLiteDB), and write to them so SQLite keeps its side files.
func startAgentStores(t *testing.T, dir string) (*persistence.Store, *sql.DB, string) {
	t.Helper()
	cfg := &config.Config{
		PersistenceDBPath:       filepath.Join(dir, "state.db"),
		ResourceHistorySpoolDir: filepath.Join(dir, "resource-history"),
		ErrorReportSpoolDir:     filepath.Join(dir, "diagnostic-incidents"),
	}
	store, err := openServerPersistence(cfg, nil)
	if err != nil {
		t.Fatalf("open state store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.UpsertWorkspaceMetadata(persistence.WorkspaceMetadata{WorkspaceID: "ws-1", Repository: "o/r"}); err != nil {
		t.Fatalf("write state store: %v", err)
	}
	events, err := eventstore.New(filepath.Join(dir, "events.db"))
	if err != nil {
		t.Fatalf("open event store: %v", err)
	}
	t.Cleanup(func() { _ = events.Close() })
	events.Append(eventstore.EventRecord{ID: "e1", Type: "probe", Level: "info", Message: "x", CreatedAt: time.Now().UTC().Format(time.RFC3339)})
	if got, err := events.ListByTypePrefix("probe", 0); err != nil || len(got) != 1 {
		t.Fatalf("agent cannot read its event store: %v %v", got, err)
	}
	metrics, err := resourcemon.New(filepath.Join(dir, "metrics.db"), time.Hour)
	if err != nil {
		t.Fatalf("open metrics store: %v", err)
	}
	t.Cleanup(func() { _ = metrics.Close() })
	msgPath := messageReporterDBPath(cfg.PersistenceDBPath, "ws-1")
	msgDB, err := openSQLiteDB(msgPath)
	if err != nil {
		t.Fatalf("open message database: %v", err)
	}
	t.Cleanup(func() { _ = msgDB.Close() })
	if _, err := msgDB.Exec(`CREATE TABLE IF NOT EXISTS probe (body TEXT); INSERT INTO probe VALUES ('hello')`); err != nil {
		t.Fatalf("write message database: %v", err)
	}
	return store, msgDB, msgPath
}

func assertPrivateToAgent(t *testing.T, nobody *user.User, dir, msgPath string) {
	t.Helper()
	files := []string{filepath.Base(msgPath), filepath.Base(msgPath) + "-wal", filepath.Base(msgPath) + "-shm"}
	for _, db := range []string{"state.db", "events.db", "metrics.db"} {
		files = append(files, db, db+"-wal", db+"-shm")
	}
	for _, name := range files {
		path := filepath.Join(dir, name)
		if _, err := os.Lstat(path); err != nil {
			t.Fatalf("liveness: %s should exist while the stores are open: %v", name, err)
		}
		if runAsNobody(t, nobody, "cat", path) {
			t.Errorf("another account can read %s", name)
		}
	}
	if runAsNobody(t, nobody, "ls", dir) {
		t.Error("another account can list the state folder")
	}
	if !runAsNobody(t, nobody, "test", "-x", dir) {
		t.Error("the state folder must stay passable, for folders inside it other accounts need")
	}
}

func TestStateFiles_FreshStartKeepsDatabasesAndSideFilesPrivate(t *testing.T) {
	nobody := stateFilesNobody(t)
	dir := stateFolder(t)
	store, msgDB, msgPath := startAgentStores(t, dir)
	assertPrivateToAgent(t, nobody, dir, msgPath)

	// Owner path: the agent still reads and writes both.
	if meta, err := store.GetWorkspaceMetadata("ws-1"); err != nil || meta == nil || meta.Repository != "o/r" {
		t.Fatalf("agent cannot read its state store: %v %v", meta, err)
	}
	var body string
	if err := msgDB.QueryRow(`SELECT body FROM probe`).Scan(&body); err != nil || body != "hello" {
		t.Fatalf("agent cannot read its message database: %q %v", body, err)
	}
}

const oldAgentEnv = "SAM_STATE_FILES_OLD_AGENT_DB"

// TestStateFilesOldAgentHelper is not a test on its own: run with oldAgentEnv set, it is an
// earlier agent that opens a database the way agents did before (SQLite creates every file 0644
// under umask 022), writes to it, and is killed without closing it, leaving its side files.
func TestStateFilesOldAgentHelper(t *testing.T) {
	path := os.Getenv(oldAgentEnv)
	if path == "" {
		t.Skip("helper process for TestStateFiles_RestartOverLooseFilesMakesThemPrivate")
	}
	db, err := sql.Open("sqlite", "file:"+path+"?cache=shared&mode=rwc&_journal_mode=WAL")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS old (v TEXT); INSERT INTO old VALUES ('kept')`); err != nil {
		t.Fatal(err)
	}
	_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
}

// A node whose earlier agent was killed with its databases at SQLite's default modes: the next
// start makes them private, and the agent keeps what they hold.
func TestStateFiles_RestartOverLooseFilesMakesThemPrivate(t *testing.T) {
	nobody := stateFilesNobody(t)
	dir := stateFolder(t)
	msgPath := messageReporterDBPath(filepath.Join(dir, "state.db"), "ws-1")
	for _, path := range []string{filepath.Join(dir, "state.db"), filepath.Join(dir, "events.db"), filepath.Join(dir, "metrics.db"), msgPath} {
		cmd := exec.Command(os.Args[0], "-test.run", "^TestStateFilesOldAgentHelper$")
		cmd.Env = append(os.Environ(), oldAgentEnv+"="+path)
		err := cmd.Run()
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
			t.Fatalf("precondition: the old agent should be killed, got %v", err)
		}
		info, _ := os.Stat(path + "-wal")
		if info == nil || info.Mode().Perm() != 0o644 {
			t.Fatalf("precondition: a killed old agent's %s-wal should be 0644, got %v", filepath.Base(path), info)
		}
	}
	// Spool folders and a remembered-chats folder an earlier agent left loose, with a file another
	// account could read by name.
	spooled := []string{filepath.Join(dir, "resource-history", "sample.json"), filepath.Join(dir, "diagnostic-incidents", "incident.json"), filepath.Join(dir, "sessions", "chat.json")}
	for _, p := range spooled {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("{}"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if !runAsNobody(t, nobody, "cat", msgPath+"-wal") || !runAsNobody(t, nobody, "cat", spooled[0]) || !runAsNobody(t, nobody, "cat", spooled[2]) {
		t.Fatal("precondition: the loose files should be readable before the fix runs")
	}

	_, msgDB, _ := startAgentStores(t, dir)
	assertPrivateToAgent(t, nobody, dir, msgPath)
	for _, p := range spooled {
		if runAsNobody(t, nobody, "cat", p) {
			t.Errorf("another account can read %s", p)
		}
	}
	var v string
	if err := msgDB.QueryRow(`SELECT v FROM old`).Scan(&v); err != nil || v != "kept" {
		t.Fatalf("agent lost what its message database held: %q %v", v, err)
	}
	stateDB, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "state.db")+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer stateDB.Close()
	v = ""
	if err := stateDB.QueryRow(`SELECT v FROM old`).Scan(&v); err != nil || v != "kept" {
		t.Fatalf("agent lost what its state database held: %q %v", v, err)
	}
}
