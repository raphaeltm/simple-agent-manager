package machine

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// keptFolders makes the walk see the folders as macOS sees its per-user folders in /private/var/folders:
// flagged so that even root cannot remove them (keptBySystem), which unlinkEntryAt refuses with EPERM.
// flagged lists the folders that carry the flag; refused, those macOS will not let go (the flagged ones,
// and others a test names).
func keptFolders(t *testing.T, flagged, refused []string) {
	t.Helper()
	wasFlag, wasUnlink := keptBySystem, unlinkEntryAt
	t.Cleanup(func() { keptBySystem, unlinkEntryAt = wasFlag, wasUnlink })
	keys := map[inodeKey]bool{}
	for _, path := range flagged {
		var st unix.Stat_t
		if err := unix.Lstat(path, &st); err != nil {
			t.Fatal(err)
		}
		keys[keyOf(&st)] = true
	}
	keptBySystem = func(st *unix.Stat_t) bool { return keys[keyOf(st)] }
	names := map[string]bool{}
	for _, path := range slices.Concat(flagged, refused) {
		names[filepath.Base(path)] = true
	}
	unlinkEntryAt = func(dir int, name string, flags int) error {
		if names[name] {
			return unix.EPERM
		}
		return wasUnlink(dir, name, flags)
	}
}

func mkdirs(t *testing.T, mode os.FileMode, paths ...string) {
	t.Helper()
	for _, path := range paths {
		if err := os.Mkdir(path, mode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, mode); err != nil { // past the umask
			t.Fatal(err)
		}
	}
}

func modeOf(t *testing.T, path string) (uint32, uint32) {
	t.Helper()
	var st unix.Stat_t
	if err := unix.Lstat(path, &st); err != nil {
		t.Fatal(err)
	}
	return st.Uid, uint32(st.Mode) & 0o7777
}

// macOS makes a folder for each user in /private/var/folders and keeps it, flagged so that even root
// cannot remove it. The walk empties it, leaves it as macOS made it for the next chat with the number,
// and counts it apart; the number does not wait for it.
func TestAFolderMacOSKeepsForTheUserIsEmptiedAndLeftForTheNextChat(t *testing.T) {
	root := t.TempDir()
	user := filepath.Join(root, "0mt0001")
	temp, cache, vault := filepath.Join(user, "T"), filepath.Join(user, "C"), filepath.Join(user, "0")
	trust, store := filepath.Join(temp, "com.apple.trustd"), filepath.Join(vault, "com.apple.LaunchServices.dv")
	mkdirs(t, 0o755, user, vault)
	mkdirs(t, 0o700, temp, cache, trust, store)
	writeLeft(t, filepath.Join(temp, "left"), 0o644)
	writeLeft(t, filepath.Join(trust, "left"), 0o600)
	keptFolders(t, []string{user, temp, cache, vault, trust}, []string{store})
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	// macOS lets no program but its own look in the data vault, root included.
	if err := os.Chmod(store, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(store, 0o700) })
	walk.protected = func(path string, _ *unix.Stat_t, _ error) bool { return path == store }
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	slices.Sort(walk.kept)
	if want := []string{user, vault, cache, temp, trust}; !slices.Equal(walk.kept, want) {
		t.Errorf("kept %v, want %v", walk.kept, want)
	}
	if !slices.Equal(walk.skipped, []string{store}) {
		t.Errorf("skipped %v, want only the data vault", walk.skipped)
	}
	if tally := walk.tally[uint32(os.Getuid())]; tally == nil || tally.stuckN != 0 || tally.removed != 2 {
		t.Errorf("the walk did not empty the kept folders and only that: %+v", tally)
	}
	for path, want := range map[string]uint32{user: 0o755, temp: 0o700, trust: 0o700} {
		if uid, mode := modeOf(t, path); uid != uint32(os.Getuid()) || mode != want {
			t.Errorf("%s is %d %o, not as macOS made it", path, uid, mode)
		}
	}
	if entries, err := os.ReadDir(temp); err != nil || len(entries) != 1 {
		t.Errorf("the user's temporary folder holds %v (%v)", entries, err)
	}
}

// Only a folder that macOS keeps by its flag, closed to group and others and with nothing left in it but
// what the walk leaves out, is kept. Any other folder macOS will not let go is stuck, and the number
// waits.
func TestAFolderMacOSWillNotRemoveIsStuckUnlessItIsOneItKeepsEmpty(t *testing.T) {
	// takeAway gives folders to this test's own user, so that a folder taken away shows (isTakenAway).
	wasUID, wasGID := rootUID, rootGID
	t.Cleanup(func() { rootUID, rootGID = wasUID, wasGID })
	rootUID, rootGID = os.Getuid(), os.Getgid()
	for _, c := range []struct {
		name string
		make func(t *testing.T, folder string) (flagged, refused []string)
		// err, when set, is how macOS refuses to remove the folder instead of EPERM.
		err error
		// stuck: how many entries are stuck, each counted once.
		stuck int
	}{
		{"without the flag", func(t *testing.T, folder string) ([]string, []string) {
			mkdirs(t, 0o700, folder)
			return nil, []string{folder}
		}, nil, 1},
		{"with a file it could not remove in it", func(t *testing.T, folder string) ([]string, []string) {
			mkdirs(t, 0o700, folder)
			writeLeft(t, filepath.Join(folder, "stays"), 0o644)
			return []string{folder}, []string{filepath.Join(folder, "stays")}
		}, nil, 2},
		{"open for others to write", func(t *testing.T, folder string) ([]string, []string) {
			mkdirs(t, 0o757, folder)
			return []string{folder}, nil
		}, nil, 1},
		{"open for the group to write", func(t *testing.T, folder string) ([]string, []string) {
			mkdirs(t, 0o770, folder)
			return []string{folder}, nil
		}, nil, 1},
		{"refused for another reason", func(t *testing.T, folder string) ([]string, []string) {
			mkdirs(t, 0o700, folder)
			return []string{folder}, nil
		}, unix.EIO, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			folder := filepath.Join(t.TempDir(), "T")
			flagged, refused := c.make(t, folder)
			keptFolders(t, flagged, refused)
			if c.err != nil {
				refuse := unlinkEntryAt
				unlinkEntryAt = func(dir int, name string, flags int) error {
					if name == filepath.Base(folder) {
						return c.err
					}
					return refuse(dir, name, flags)
				}
			}
			walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
			walk.protected = func(string, *unix.Stat_t, error) bool { return false }
			if err := walk.root(t.Context(), filepath.Dir(folder)); err != nil {
				t.Fatal(err)
			}
			if slices.Contains(walk.kept, folder) {
				t.Errorf("the folder counts as kept by macOS: %v", walk.kept)
			}
			if tally := walk.tally[uint32(os.Getuid())]; tally == nil || tally.stuckN != c.stuck {
				t.Errorf("stuck %+v, want %d, so the number waits and the count is right", tally, c.stuck)
			}
			// One macOS keeps is the next chat's own temporary folder: given away, that chat could not
			// write in it. It stays as it was.
			var st unix.Stat_t
			if err := unix.Lstat(folder, &st); err != nil {
				t.Fatal(err)
			}
			if slices.Contains(flagged, folder) && (isTakenAway(&st) || len(walk.taken) > 0) {
				t.Errorf("a folder macOS keeps was taken away: %o, %v", st.Mode&0o7777, walk.taken)
			}
		})
	}
}

// A check round looks again at what a folder macOS keeps holds, changed or not, so a file the walk left
// out in it leaves it kept, not stuck.
func TestAFolderMacOSKeepsWithAFileLeftOutStaysKeptInTheCheck(t *testing.T) {
	root := t.TempDir()
	temp := filepath.Join(root, "T")
	guarded := filepath.Join(temp, "guarded")
	mkdirs(t, 0o700, temp)
	writeLeft(t, guarded, 0o600)
	keptFolders(t, []string{temp}, []string{guarded})
	protected := func(path string, _ *unix.Stat_t, _ error) bool { return path == temp }
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	walk.protected = protected
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(walk.kept, []string{temp}) || !slices.Equal(walk.skipped, []string{guarded}) {
		t.Fatalf("the walk kept %v and left out %v", walk.kept, walk.skipped)
	}
	check := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	check.protected = protected
	check.verify, check.since = true, time.Now().Add(time.Hour) // nothing changed since
	if err := check.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(check.kept, []string{temp}) {
		t.Errorf("the check kept %v, want the folder macOS keeps", check.kept)
	}
	if tally := check.tally[uint32(os.Getuid())]; tally != nil && tally.stuckN != 0 {
		t.Errorf("the check found the kept folder stuck: %+v", tally)
	}
}
