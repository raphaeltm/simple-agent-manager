//go:build darwin

package machine

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestTheSweepThreadReadsAndWritesAtTheLowestPriority(t *testing.T) {
	got := make(chan error, 1)
	var before, after bool
	go func() {
		var err error
		if before, err = threadInBackground(); err == nil {
			if err = throttleThisThread(); err == nil {
				after, err = threadInBackground()
			}
		}
		got <- err
	}()
	if err := <-got; err != nil {
		t.Fatal(err)
	}
	if before || !after {
		t.Fatalf("in the background before: %v, after: %v; want false, then true", before, after)
	}
	if inBackground, err := threadInBackground(); err != nil || inBackground {
		t.Errorf("the test's own thread is in the background (%v, %v)", inBackground, err)
	}
}

// The walk of a release, the list of the folders open to everybody and the walk before a new chat
// each read and write at the lowest priority, on the thread they run on.
func TestTheWalksRunAtTheLowestPriority(t *testing.T) {
	_, a := chatsLayout(t)
	root := t.TempDir()
	sweeper := useSweep(t, 7, root)
	writeLeft(t, filepath.Join(root, "left"), 0o644)
	var mu sync.Mutex
	seen := map[string][]bool{}
	note := func(what string) {
		inBackground, err := threadInBackground()
		mu.Lock()
		defer mu.Unlock()
		seen[what] = append(seen[what], inBackground && err == nil)
	}
	sweepWalked = func(string) { note("walk") }
	inventoryListed = func() { note("list") }

	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Fatalf("the walk did not end clear: %v", err)
	}
	was := sharedFolders
	t.Cleanup(func() { sharedFolders = was })
	sharedFolders = []string{t.TempDir()}
	walks := len(seen["walk"])
	if err := sweepShared(t.Context(), os.Getuid()); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seen["list"]) == 0 || walks == 0 || len(seen["walk"]) == walks {
		t.Fatalf("not every walk was seen: %v", seen)
	}
	for what, all := range seen {
		if slices.Contains(all, false) {
			t.Errorf("the %s ran above the lowest priority: %v", what, all)
		}
	}
}

// Measures a walk of real folders without removing anything (no users given), for the arithmetic
// of the bound: SAM_SWEEP_PROBE lists the folders, separated by colons.
func TestMeasureTheSweepOfThisMac(t *testing.T) {
	roots := os.Getenv("SAM_SWEEP_PROBE")
	if roots == "" {
		t.Skip("SAM_SWEEP_PROBE is not set")
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := throttleThisThread(); err != nil {
			t.Error(err)
		}
		walk := newSweepWalk(sweepUsers{})
		start := time.Now()
		for _, root := range strings.Split(roots, ":") {
			began, entries := time.Now(), walk.entries
			if err := walk.root(t.Context(), root); err != nil {
				t.Error(err)
			}
			t.Logf("%s: %d entries in %s", root, walk.entries-entries, time.Since(began).Round(time.Millisecond))
		}
		elapsed := time.Since(start)
		t.Logf("walk: %d entries in %s (%.0f a second), %d folders not looked into", walk.entries, elapsed.Round(time.Millisecond), float64(walk.entries)/elapsed.Seconds(), len(walk.blind))
		for i, b := range walk.blind {
			if i == 40 {
				break
			}
			t.Logf("not looked into: %s", b)
		}
		check := newSweepWalk(sweepUsers{})
		check.verify, check.since = true, start
		began := time.Now()
		for _, root := range strings.Split(roots, ":") {
			if err := check.root(t.Context(), root); err != nil {
				t.Error(err)
			}
		}
		t.Logf("check: %d entries in %s, %d folders changed since the walk began", check.entries, time.Since(began).Round(time.Millisecond), check.changed)
	}()
	<-done
}

// TestMeasureTheListOfThisMac lists, as the service does, the folders open to everybody on this Mac's
// disk that the walk does not go through anyway. It only reads. SAM_INVENTORY_PROBE is SAM's folder.
func TestMeasureTheListOfThisMac(t *testing.T) {
	sam := os.Getenv("SAM_INVENTORY_PROBE")
	if sam == "" {
		t.Skip("SAM_INVENTORY_PROBE is not set")
	}
	was := inventoryRoot
	inventoryRoot = "/System/Volumes/Data"
	t.Cleanup(func() { inventoryRoot = was })
	var i sweepInventory
	done := make(chan struct{})
	start := time.Now()
	go i.list(done, sweepRoots(accountLauncher{layout: Layout{Root: sam}}))
	<-done
	t.Logf("list: %s, %d folders open to everybody, failed: %v", time.Since(start).Round(time.Millisecond), len(i.folders), i.failed)
	for _, folder := range i.folders {
		t.Logf("open to everybody: %s", folder)
	}
}

// TestListWhereRootCannotLook writes to SAM_PROTECTED_PROBE the folders of this Mac's data volume that
// macOS keeps even from root, and the places left out. It only reads.
func TestListWhereRootCannotLook(t *testing.T) {
	out := os.Getenv("SAM_PROTECTED_PROBE")
	if out == "" {
		t.Skip("SAM_PROTECTED_PROBE is not set")
	}
	walk := newSweepWalk(sweepUsers{})
	walk.skip, walk.protected = skippedBySweep(), protectedFromSweep
	if err := walk.root(t.Context(), dataVolume); err != nil {
		t.Fatal(err)
	}
	places := slices.Concat(walk.skipped, sweepSkipped)
	t.Logf("%d kept from root, %d left out, %d not looked into", len(walk.skipped), len(sweepSkipped), len(walk.blind))
	for _, b := range walk.blind {
		t.Logf("not looked into: %s", b)
	}
	if err := os.WriteFile(out, []byte(strings.Join(places, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
}

// TestTryToWriteThere, run as a chat's user, tries to make a new file in each folder listed in
// SAM_WRITE_PROBE, and removes any it could make.
func TestTryToWriteThere(t *testing.T) {
	list := os.Getenv("SAM_WRITE_PROBE")
	if list == "" {
		t.Skip("SAM_WRITE_PROBE is not set")
	}
	data, err := os.ReadFile(list)
	if err != nil {
		t.Fatal(err)
	}
	refused := map[string]int{}
	for _, folder := range strings.Fields(string(data)) {
		path := filepath.Join(folder, ".sam-write-probe")
		fd, err := unix.Open(path, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
		if err == nil {
			unix.Close(fd)
			t.Errorf("a chat could write in %s (removed again: %v)", folder, os.Remove(path))
			continue
		}
		refused[err.Error()]++
	}
	t.Logf("refused: %v", refused)
}

// lockedTree makes, in a new folder, what a user can lock against changes: a file, a folder with a
// file in it, and a link, each with the user-immutable flag, and a file in a folder of another user
// that is append-only.
func lockedTree(t *testing.T) (root, others string) {
	t.Helper()
	root = t.TempDir()
	mustWrite := func(path string) {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite(filepath.Join(root, "file"))
	mustWrite(filepath.Join(root, "folder", "inside"))
	mustWrite(filepath.Join(root, "theirs", "in-theirs"))
	if err := os.Symlink("/nowhere", filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{filepath.Join(root, "file"), filepath.Join(root, "folder", "inside"), filepath.Join(root, "folder")} {
		if err := unix.Chflags(path, unix.UF_IMMUTABLE); err != nil {
			t.Fatal(err)
		}
	}
	if out, err := exec.Command("/usr/bin/chflags", "-h", "uchg", filepath.Join(root, "link")).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	others = filepath.Join(root, "theirs")
	if err := os.Chown(others, 5299, 5299); err != nil {
		t.Fatal(err)
	}
	if err := unix.Chflags(others, unix.UF_APPEND); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = unix.Chflags(others, 0)
		_ = exec.Command("/usr/bin/chflags", "-R", "nouchg,nouappnd", root).Run()
	})
	return root, others
}

// What a user locked goes as well: its locks are cleared first. A folder of someone else it was in is
// locked as before.
func TestWhatAUserLockedGoesWithTheWalk(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("only root can clear the locks of another user")
	}
	root, others := lockedTree(t)
	walk := newSweepWalk(sweepUsers{0: true}) // what the test made is root's
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"file", "folder", "link", "theirs/in-theirs"} {
		if _, err := os.Lstat(filepath.Join(root, name)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s is still there (%v)", name, err)
		}
	}
	if tally := walk.tally[0]; tally == nil || tally.stuckN != 0 {
		t.Errorf("not removed: %+v", tally)
	}
	var st unix.Stat_t
	if err := unix.Lstat(others, &st); err != nil || st.Flags&unix.UF_APPEND == 0 {
		t.Errorf("the folder of another user is not locked as before: %v, flags %#x", err, st.Flags)
	}
}

// The folder of a chat that ended goes with what its user locked in it.
func TestAChatFolderGoesWithWhatItsUserLocked(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("only root can clear the locks of another user")
	}
	root, others := lockedTree(t)
	if err := unix.Chflags(others, 0); err != nil {
		t.Fatal(err)
	}
	if err := vacate(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(root); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the folder is still there (%v)", err)
	}
}

// A folder taken away from a released user loses its access list too: an entry in it would still let
// the next chat with the number add or remove names there.
func TestAFolderTakenAwayLosesItsAccessList(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("only root can take a folder away")
	}
	const released = 4_000_000_123 // a user no account has
	root := t.TempDir()
	box := filepath.Join(root, "box")
	others := filepath.Join(box, "others") // root's: the walk leaves it, so the folder is not empty
	if err := os.MkdirAll(others, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chown(box, released, 0); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("/bin/chmod", "+a", "everyone allow add_file,add_subdirectory,delete_child", box).CombinedOutput(); err != nil {
		t.Fatalf("chmod +a: %v: %s", err, out)
	}
	if !hasAccessList(t, box) {
		t.Fatal("the folder has no access list to begin with")
	}
	walk := newSweepWalk(sweepUsers{released: true})
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	var st unix.Stat_t
	if err := unix.Lstat(box, &st); err != nil || st.Uid != 0 || st.Mode&0o7777 != 0o505 {
		t.Fatalf("the folder was not taken away: %v, uid %d, mode %o", err, st.Uid, st.Mode&0o7777)
	}
	if hasAccessList(t, box) {
		t.Error("the folder taken away keeps its access list")
	}
}

// hasAccessList says whether ls lists access list entries for a file, on the lines after its own.
func hasAccessList(t *testing.T, path string) bool {
	t.Helper()
	out, err := exec.Command("/bin/ls", "-lde", path).Output()
	if err != nil {
		t.Fatal(err)
	}
	return len(strings.Split(strings.TrimSpace(string(out)), "\n")) > 1
}
