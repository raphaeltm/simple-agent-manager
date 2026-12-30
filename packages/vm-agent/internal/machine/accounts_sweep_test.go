package machine

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// useSweep gives a test its own walk over roots, in which the files of number belong to this test's
// own user (every file a test makes is), and every other number to a user no file has.
func useSweep(t *testing.T, number int, roots ...string) *fileSweeper {
	t.Helper()
	wasFiles, wasRoots, wasUser, wasWalked, wasVolume, wasListed, wasLooked, wasEntries := files, sweepRoots, sweepUserOf, sweepWalked, inventoryRoot, inventoryListed, sweepLooked, sweepListed
	t.Cleanup(func() {
		files, sweepRoots, sweepUserOf, sweepWalked, inventoryRoot, inventoryListed, sweepLooked, sweepListed = wasFiles, wasRoots, wasUser, wasWalked, wasVolume, wasListed, wasLooked, wasEntries
	})
	files = newFileSweeper()
	inventoryRoot = t.TempDir() // an empty volume
	sweepRoots = func(accountLauncher) []string { return roots }
	me := uint32(os.Getuid())
	sweepUserOf = func(n int) uint32 {
		if n == number {
			return me
		}
		return 4_000_000_000 + uint32(n)
	}
	return files
}

// walkedLog records each folder a walk went through.
type walkedLog struct {
	mu    sync.Mutex
	paths []string
	then  func(path string)
}

func (l *walkedLog) hook(path string) {
	l.mu.Lock()
	l.paths = append(l.paths, path)
	then := l.then
	l.mu.Unlock()
	if then != nil {
		then(path)
	}
}

func (l *walkedLog) count(path string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, p := range l.paths {
		if p == path {
			n++
		}
	}
	return n
}

func writeLeft(t *testing.T, path string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("left by the chat"), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil { // past the umask
		t.Fatal(err)
	}
}

func absent(path string) bool {
	_, err := os.Lstat(path)
	return errors.Is(err, os.ErrNotExist)
}

// The removal of a chat walks the places others reach: what its user left there goes, a file with a
// name elsewhere is closed to all and emptied, and a link is removed without being followed. The
// number then goes to the next chat.
func TestARemovedChatsFilesGoFromThePlacesOthersReach(t *testing.T) {
	withJanitor(t)
	a, _ := onAMac(t)
	layout := a.layout
	if err := os.MkdirAll(layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	number := newChat(t, a, "A")
	shared, elsewhere := t.TempDir(), t.TempDir()
	useSweep(t, number, shared)

	program := filepath.Join(shared, "tool")
	writeLeft(t, program, os.ModeSetuid|0o755)
	deep := filepath.Join(shared, "a", "b", "c", "notes")
	writeLeft(t, deep, 0o644)
	kept := filepath.Join(elsewhere, "kept")
	writeLeft(t, kept, 0o644)
	if err := os.Symlink(elsewhere, filepath.Join(shared, "away")); err != nil {
		t.Fatal(err)
	}
	second := filepath.Join(elsewhere, "second-name")
	if err := os.Link(program, second); err != nil {
		t.Fatal(err)
	}

	if err := a.Remove(t.Context(), "A"); err != nil {
		t.Fatalf("the chat was not removed: %v", err)
	}
	for _, path := range []string{program, deep, filepath.Join(shared, "a"), filepath.Join(shared, "away")} {
		if !absent(path) {
			t.Errorf("%s is still there", path)
		}
	}
	if absent(kept) {
		t.Error("the walk followed a link out of the places it walks")
	}
	info, err := os.Lstat(second)
	if err != nil {
		t.Fatalf("the other name of the file went, or cannot be looked at: %v", err)
	}
	if info.Mode().Perm() != 0 || info.Mode()&(os.ModeSetuid|os.ModeSetgid) != 0 || info.Size() != 0 {
		t.Errorf("the file's other name is %v with %d bytes, want mode 0 and empty", info.Mode(), info.Size())
	}
	if _, waiting := layout.waiting(number, time.Now()); waiting {
		t.Error("the number waits after a walk that ended with nothing left")
	}
	var out strings.Builder
	if err := printAccounts(&out, layout); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "last walk for files ended") || !strings.Contains(out.String(), " 1 emptied, 0 not removed, 0 not looked into, 0 skipped") {
		t.Errorf("machine accounts does not say what the walk did:\n%s", out.String())
	}
	if err := os.Remove(layout.SlotDir("A")); err != nil { // as the slot manager does next
		t.Fatal(err)
	}
	if got := newChat(t, a, "B"); got != number {
		t.Errorf("the next chat got number %d, want %d", got, number)
	}
}

// What belongs to other users is not touched (control for the walk's choice of files).
func TestTheWalkLeavesTheFilesOfOthers(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "sub", "theirs")
	writeLeft(t, path, os.ModeSetuid|0o755)
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()) + 1: true})
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(path)
	if err != nil || info.Mode() != os.ModeSetuid|0o755 {
		t.Errorf("a file of another user was changed: %v %v", info, err)
	}
}

// A file moved from a folder the walk has not reached into one it has walked is found by the check
// that follows the walk: the folder it went into changed since the walk began.
func TestAFileMovedPastTheWalkIsFoundByTheCheck(t *testing.T) {
	_, a := chatsLayout(t)
	walkedFirst, walkedLast := t.TempDir(), t.TempDir()
	sweeper := useSweep(t, 7, walkedFirst, walkedLast)
	from, to := filepath.Join(walkedLast, "moved"), filepath.Join(walkedFirst, "moved")
	writeLeft(t, from, 0o644)
	var once sync.Once
	log := &walkedLog{then: func(path string) {
		if path == walkedFirst {
			once.Do(func() {
				if err := os.Rename(from, to); err != nil {
					t.Error(err)
				}
			})
		}
	}}
	sweepWalked = log.hook

	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Fatalf("the walk did not end clear: %v", err)
	}
	if !absent(to) || !absent(from) {
		t.Error("the file moved past the walk is still there")
	}
	if log.count(walkedFirst) < 2 {
		t.Errorf("the folder the file went into was walked %d times, want again in a check", log.count(walkedFirst))
	}
}

// A folder the walk changed itself is looked into again by the check: a file moved there in the
// same tick of the clock as the walk's own change leaves the folder with the same change time.
func TestAFolderTheWalkChangedIsLookedIntoAgain(t *testing.T) {
	_, a := chatsLayout(t)
	root := t.TempDir()
	sweeper := useSweep(t, 7, root)
	writeLeft(t, filepath.Join(root, "removed"), 0o644)
	time.Sleep(2 * sweepClockSlack) // so that only the walk's own change counts
	looked := &walkedLog{}
	sweepLooked = looked.hook
	t.Cleanup(func() { sweepLooked = nil })

	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Fatalf("the walk did not end clear: %v", err)
	}
	if n := looked.count(root); n != 2 {
		t.Errorf("the folder the walk changed was looked into %d times, want in the walk and the check", n)
	}
}

// A folder moved past the walk keeps its own change time, and so does what is in it: the check looks
// at all of it, since the folder it went into changed.
func TestAFolderMovedPastTheWalkIsFoundByTheCheck(t *testing.T) {
	_, a := chatsLayout(t)
	walkedFirst, walkedLast := t.TempDir(), t.TempDir()
	sweeper := useSweep(t, 7, walkedFirst, walkedLast)
	from, to := filepath.Join(walkedLast, "tree"), filepath.Join(walkedFirst, "tree")
	writeLeft(t, filepath.Join(from, "sub", "file"), 0o644)
	time.Sleep(2 * sweepClockSlack) // so that the folders below it count as unchanged since the walk
	var once sync.Once
	sweepWalked = (&walkedLog{then: func(path string) {
		if path == walkedFirst {
			once.Do(func() {
				if err := os.Rename(from, to); err != nil {
					t.Error(err)
				}
			})
		}
	}}).hook

	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Fatalf("the walk did not end clear: %v", err)
	}
	if !absent(filepath.Join(to, "sub", "file")) {
		t.Error("the file in the folder moved past the walk is still there")
	}
}

// A file with another name that could not be emptied keeps the name the walk found: the release
// waits, and the next try finds it again.
func TestAFileThatCouldNotBeEmptiedKeepsItsName(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root opens any file for writing")
	}
	root, elsewhere := t.TempDir(), t.TempDir()
	path := filepath.Join(root, "linked")
	writeLeft(t, path, 0o444)
	if err := os.Link(path, filepath.Join(elsewhere, "other")); err != nil {
		t.Fatal(err)
	}
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if absent(path) {
		t.Error("the walk took the name of a file it could not empty")
	}
	if tally := walk.tally[uint32(os.Getuid())]; tally == nil || tally.stuckN != 1 {
		t.Errorf("the file is not stuck: %+v", tally)
	}
}

// A folder of a released user that keeps files of others cannot go, so it is given to root and wheel,
// and nobody may add or remove names in it: the next chat with the number has no folder of its own
// there. Nobody gains anything: others keep only the reading and entering they had. A later pass
// removes the folder once the others' files are gone too, so such folders do not pile up.
func TestAFolderThatKeepsOthersFilesIsTakenAwayAndGoesOnceEmpty(t *testing.T) {
	wasRoot, wasGroup, wasSkipped := rootUID, rootGID, sweepSkipped
	t.Cleanup(func() { rootUID, rootGID, sweepSkipped = wasRoot, wasGroup, wasSkipped })
	rootUID, rootGID = os.Getuid(), os.Getgid() // a test can only give a folder to its own user and group
	for _, c := range []struct {
		name      string
		old, want os.FileMode
	}{
		{"open to all, sticky", 0o777 | os.ModeSticky, 0o505},
		{"readable by all", 0o755, 0o505},
		{"closed to others", 0o700, 0o500},
		{"shared with a group", 0o770, 0o500},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, a := chatsLayout(t)
			root := t.TempDir()
			sweeper := useSweep(t, 7, root)
			box := filepath.Join(root, "box")
			others := filepath.Join(box, "others") // stands in for files the walk must leave: it is left out
			writeLeft(t, filepath.Join(others, "file"), 0o644)
			writeLeft(t, filepath.Join(box, "mine"), 0o644)
			sweepSkipped = []string{others}
			if groups, _ := os.Getgroups(); c.old&0o070 != 0 {
				for _, g := range groups {
					if g != rootGID {
						_ = os.Lchown(box, -1, g) // the old group must not stay
						break
					}
				}
			}
			if err := os.Chmod(box, c.old); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(box, 0o700) })

			if err := sweeper.try(t.Context(), a, 7); err != nil {
				t.Fatalf("the walk did not end clear: %v", err)
			}
			info, err := os.Lstat(box)
			if err != nil {
				t.Fatal(err)
			}
			if got := info.Mode() & (os.ModePerm | os.ModeSticky | os.ModeSetuid | os.ModeSetgid); got != c.want {
				t.Errorf("the folder that keeps files of others has mode %o, want %o", got, c.want)
			}
			if st := info.Sys().(*syscall.Stat_t); int(st.Uid) != rootUID || int(st.Gid) != rootGID {
				t.Errorf("the folder is %d:%d, want %d:%d", st.Uid, st.Gid, rootUID, rootGID)
			}
			if !absent(filepath.Join(box, "mine")) || absent(filepath.Join(others, "file")) {
				t.Error("the walk did not remove the user's file and leave the others'")
			}
			if os.Getuid() != 0 {
				if err := os.WriteFile(filepath.Join(box, "new"), nil, 0o644); err == nil {
					t.Error("a name could be added to the folder taken away")
				}
				if err := os.Rename(others, filepath.Join(box, "moved")); err == nil {
					t.Error("a name could be moved in the folder taken away")
				}
			}
			if record, _ := os.ReadFile(a.layout.sweepTaken()); !strings.Contains(string(record), box) {
				t.Fatalf("the folder taken away is not recorded: %q", record)
			}

			// The others' files go, then the next pass, for another release, removes the empty folder.
			if err := errors.Join(os.Chmod(box, 0o700), os.RemoveAll(others), os.Chmod(box, c.want)); err != nil {
				t.Fatal(err)
			}
			if err := sweeper.try(t.Context(), a, 8); err != nil {
				t.Fatalf("the next walk did not end clear: %v", err)
			}
			if !absent(box) {
				t.Error("the empty folder taken away is still there")
			}
			if _, err := os.Stat(a.layout.sweepTaken()); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("the record still lists folders: %v", err)
			}
		})
	}
}

// Others change the shared folders all the time. A check that looks into every changed folder and
// comes upon nothing of the released users ends the walk: what others do there does not keep it going.
func TestOthersChangingFoldersDoNotKeepTheWalkGoing(t *testing.T) {
	_, a := chatsLayout(t)
	busy := t.TempDir()
	sweeper := useSweep(t, -1, busy) // the files made here are of another user than number 3's
	made := 0
	log := &walkedLog{then: func(path string) {
		if path == busy {
			made++
			writeLeft(t, filepath.Join(busy, fmt.Sprintf("other-%d", made)), 0o644)
		}
	}}
	sweepWalked = log.hook

	if err := sweeper.try(t.Context(), a, 3); err != nil {
		t.Fatalf("the walk did not end clear: %v", err)
	}
	if n := log.count(busy); n != 2 {
		t.Errorf("the busy folder was gone through %d times, want the walk and one check", n)
	}
}

// Files of a released user that keep turning up in the checks mean someone moves them about faster
// than the walk: after the last check the number waits, as one that could not look, and is not retired.
func TestFilesStillMovedAboutAfterTheLastCheckKeepTheNumberWaiting(t *testing.T) {
	_, a := chatsLayout(t)
	busy := t.TempDir()
	sweeper := useSweep(t, 7, busy)
	wasChecks := sweepMaxChecks
	t.Cleanup(func() { sweepMaxChecks = wasChecks })
	sweepMaxChecks = 2
	made := 0
	log := &walkedLog{then: func(path string) {
		if path == busy {
			made++
			writeLeft(t, filepath.Join(busy, fmt.Sprintf("moved-%d", made)), 0o644)
		}
	}}
	sweepWalked = log.hook

	err := sweeper.try(t.Context(), a, 7)
	if err == nil || isFound(err) || !strings.Contains(err.Error(), "still being moved after 2 checks") {
		t.Fatalf("the number did not wait as unsettled: %v", err)
	}
	if n := log.count(busy); n != 3 {
		t.Errorf("the busy folder was gone through %d times, want the walk and 2 checks", n)
	}
	if _, cleared := sweeper.cleared[7]; cleared {
		t.Error("the number counts as clear")
	}
}

// A try waits for the walk only so long; the walk goes on without it, and a later try has its result.
// Nothing is walked twice for that: each folder is gone through by the walk and by one check.
func TestAWalkGoesOnAfterATryStopsWaiting(t *testing.T) {
	_, a := chatsLayout(t)
	root := t.TempDir()
	sweeper := useSweep(t, -1, root) // number 3's user owns nothing here, so every folder stays
	for _, folder := range []string{"c1", "c2", "c3"} {
		writeLeft(t, filepath.Join(root, folder, "file"), 0o644)
	}
	time.Sleep(2 * sweepClockSlack) // so that no folder counts as changed since the walk began
	gate := make(chan struct{})
	var once sync.Once
	log := &walkedLog{then: func(path string) {
		if path != root {
			once.Do(func() { <-gate }) // the walk is slow while the first try waits
		}
	}}
	sweepWalked = log.hook

	ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	defer cancel()
	err := sweeper.try(ctx, a, 3)
	var pending sweepPending
	if !errors.As(err, &pending) || !pending.progress || !strings.Contains(err.Error(), "walking") {
		t.Fatalf("a try that stopped waiting said %v", err)
	}
	close(gate)
	if err := sweeper.try(t.Context(), a, 3); err != nil {
		t.Fatalf("the next try did not end clear: %v", err)
	}
	for _, folder := range []string{"c1", "c2", "c3"} {
		if n := log.count(filepath.Join(root, folder)); n != 2 {
			t.Errorf("%s was gone through %d times, want 2", folder, n)
		}
	}
}

// One walk serves every release waiting for it: a number whose files were looked for in the walk of
// another needs no walk of its own.
func TestOneWalkServesEveryWaitingRelease(t *testing.T) {
	_, a := chatsLayout(t)
	root := t.TempDir()
	sweeper := useSweep(t, 1, root)
	sweeper.wanting[2] = time.Now()
	log := &walkedLog{}
	sweepWalked = log.hook
	if err := sweeper.try(t.Context(), a, 1); err != nil {
		t.Fatal(err)
	}
	walks := log.count(root)
	if err := sweeper.try(t.Context(), a, 2); err != nil {
		t.Fatalf("the number covered by the walk is not clear: %v", err)
	}
	if log.count(root) != walks {
		t.Error("the second release walked again")
	}
	if len(sweeper.wanting) != 0 {
		t.Errorf("released numbers are still in later walks: %v", sweeper.wanting)
	}
}

// A walk that cannot look everywhere proves nothing: the number waits, and is not retired.
func TestAWalkThatCannotLookEverywhereKeepsTheNumberWaiting(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root opens any folder")
	}
	withJanitor(t)
	a, _ := onAMac(t)
	layout := a.layout
	if err := os.MkdirAll(layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	number := newChat(t, a, "A")
	root := t.TempDir()
	useSweep(t, number, root)
	closed := filepath.Join(root, "closed")
	writeLeft(t, filepath.Join(closed, "file"), 0o644)
	if err := os.Chmod(closed, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(closed, 0o755) })

	err := a.Remove(t.Context(), "A")
	if err == nil || !strings.Contains(err.Error(), "could not look") {
		t.Fatalf("the chat was removed, or for another reason: %v", err)
	}
	note, waiting := layout.waiting(number, time.Now())
	if !waiting || note.State != stateCouldNotLook || layout.isRetired(number) {
		t.Errorf("the number does not wait as could not look: %+v %v", note, waiting)
	}
	// What holds the number, and what to do about it, is in the stored note machine accounts prints.
	if !strings.Contains(note.Reason, closed) || !strings.Contains(note.Reason, "close that folder to other users") {
		t.Errorf("the note does not name the folder and what to do: %q", note.Reason)
	}
	// New chats start meanwhile, on other numbers, also once the number's next try is due: the chat's
	// link holds the number until its release ends clear.
	if other := newChat(t, a, "B"); other == number {
		t.Error("a new chat got the number that waits on the walk")
	}
	timePasses(t, layout, number, clearRetryMax)
	if other := newChat(t, a, "C"); other == number {
		t.Error("a new chat got the number that waits on the walk once its next try was due")
	}
}

// A folder deeper than the walk keeps open on its way down is walked after the rest, reached again
// from its root: what a chat left there goes too.
func TestAFolderDeeperThanTheWalkGoesIsWalkedToo(t *testing.T) {
	root := t.TempDir()
	deep := root
	for range 2*sweepMaxDepth + 3 {
		deep = filepath.Join(deep, "d")
	}
	if err := os.MkdirAll(deep, 0o755); err != nil {
		t.Fatal(err)
	}
	left := filepath.Join(deep, "left")
	writeLeft(t, left, 0o644)
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	log := &walkedLog{}
	walk.walked = log.hook
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if len(walk.blind) != 0 {
		t.Errorf("could not look into %q", walk.blind)
	}
	if log.count(deep) != 1 || !absent(left) {
		t.Errorf("the deepest folder was walked %d times, and what was left there is still there: %v", log.count(deep), !absent(left))
	}
}

// A try whose walk got further does not count as one that failed, and the next one comes soon; one
// that got nowhere waits like any other.
func TestATryThatGotFurtherIsFollowedSoon(t *testing.T) {
	layout, _ := chatsLayout(t)
	now := time.Now()
	if err := layout.settle(4, sweepPending{what: "walking", progress: true}, now); err == nil {
		t.Fatal("a number with its walk under way settled")
	}
	note, _ := readNote(layout.clearing(4))
	if !note.Soon || note.Attempts != 0 || !note.nextTry().Equal(now.Add(sweepRetryPause)) {
		t.Errorf("after a try that got further: %+v, next %v", note, note.nextTry())
	}
	later := now.Add(time.Minute)
	_ = layout.settle(4, sweepPending{what: "walking"}, later)
	note, _ = readNote(layout.clearing(4))
	if note.Soon || note.Attempts != 1 || !note.nextTry().Equal(later.Add(clearRetryFirst)) {
		t.Errorf("after a try that got nowhere: %+v, next %v", note, note.nextTry())
	}
	if slices.Contains([]string{stateFound}, note.State) {
		t.Error("a walk under way counts as something found")
	}
}

// A folder open to everybody anywhere on the Mac's disk is walked like the places every Mac has, and
// a folder closed to others is not.
func TestAFolderOpenToEverybodyElsewhereIsWalkedToo(t *testing.T) {
	_, a := chatsLayout(t)
	shared := t.TempDir()
	sweeper := useSweep(t, 7, shared)
	volume := t.TempDir()
	inventoryRoot = volume
	open, closed := filepath.Join(volume, "srv", "drop"), filepath.Join(volume, "srv", "own")
	writeLeft(t, filepath.Join(open, "deep", "left"), 0o644)
	writeLeft(t, filepath.Join(closed, "kept"), 0o644)
	if err := os.Chmod(open, 0o777); err != nil {
		t.Fatal(err)
	}

	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Fatalf("the walk did not end clear: %v", err)
	}
	if !absent(filepath.Join(open, "deep")) {
		t.Error("what the chat left in a folder open to everybody is still there")
	}
	if absent(filepath.Join(closed, "kept")) {
		t.Error("a folder closed to others was walked as if open to everybody")
	}
}

// The folders open to everybody are listed after the release asked, when its user had ended: a folder
// opened to everybody after an earlier list, while the chat ran, is walked too.
func TestTheOpenFoldersAreListedAfterTheReleaseAsked(t *testing.T) {
	_, a := chatsLayout(t)
	sweeper := useSweep(t, 7, t.TempDir())
	volume := t.TempDir()
	inventoryRoot = volume
	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Fatal(err)
	}
	first := sweeper.inventory.began

	late := filepath.Join(volume, "late")
	writeLeft(t, filepath.Join(late, "left"), 0o644)
	if err := os.Chmod(late, 0o777); err != nil {
		t.Fatal(err)
	}
	sweepUserOf = func(int) uint32 { return uint32(os.Getuid()) }
	asked := time.Now()
	if err := sweeper.try(t.Context(), a, 8); err != nil {
		t.Fatal(err)
	}
	if !sweeper.inventory.began.After(first) || sweeper.inventory.began.Before(asked) {
		t.Error("the release was walked on a list that began before it asked")
	}
	if !absent(filepath.Join(late, "left")) {
		t.Error("what the chat left in a folder opened to everybody after the first list is still there")
	}
}

// A release that asks while the list of open folders is made waits for the next pass and its list: a
// folder opened to everybody after the list went past it may hold the files of its user.
func TestAReleaseThatAskedDuringTheListWaitsForTheNextOne(t *testing.T) {
	_, a := chatsLayout(t)
	sweeper := useSweep(t, 7, t.TempDir())
	me := uint32(os.Getuid())
	sweepUserOf = func(n int) uint32 {
		if n == 7 || n == 8 {
			return me
		}
		return 4_000_000_000 + uint32(n)
	}
	volume := t.TempDir()
	inventoryRoot = volume
	late := filepath.Join(volume, "late")
	writeLeft(t, filepath.Join(late, "left"), 0o644)
	if err := os.Chmod(late, 0o755); err != nil {
		t.Fatal(err)
	}
	second := make(chan error, 1)
	var once atomic.Bool
	inventoryListed = func() {
		if !once.CompareAndSwap(false, true) {
			return
		}
		// The list has gone past "late". Release 8 asks, and then its user's folder is opened.
		go func() { second <- sweeper.try(context.Background(), a, 8) }()
		eventually(t, "release 8 asked", func() bool {
			sweeper.mu.Lock()
			defer sweeper.mu.Unlock()
			_, asked := sweeper.wanting[8]
			return asked
		})
		if err := os.Chmod(late, 0o777); err != nil {
			t.Error(err)
		}
	}

	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Fatalf("release 7: %v", err)
	}
	if err := <-second; err != nil {
		t.Fatalf("release 8: %v", err)
	}
	if !absent(filepath.Join(late, "left")) {
		t.Error("release 8 ended on a pass whose list began before it asked: its file in a folder opened since is still there")
	}
}

// A list that could not be made clears no number, and the next is not begun at once.
func TestAListThatFailedClearsNothingAndWaitsToTryAgain(t *testing.T) {
	_, a := chatsLayout(t)
	sweeper := useSweep(t, 7, t.TempDir())
	inventoryRoot = filepath.Join(t.TempDir(), "missing")
	err := sweeper.try(t.Context(), a, 7)
	if err == nil || !strings.Contains(err.Error(), "could not list") {
		t.Fatalf("a missing volume was taken as listed: %v", err)
	}
	if _, cleared := sweeper.cleared[7]; cleared {
		t.Error("the number was cleared without a list")
	}
	failedAt := sweeper.inventory.failAt
	inventoryRoot = t.TempDir()
	err = sweeper.try(t.Context(), a, 7)
	if err == nil || !strings.Contains(err.Error(), "tries again after") || !sweeper.inventory.failAt.Equal(failedAt) {
		t.Errorf("a list began again at once: %v", err)
	}
}

// A place left out is left out under any path it has, as on the data volume, where the list of open
// folders finds it.
func TestAPlaceLeftOutIsLeftOutUnderEveryPath(t *testing.T) {
	root := t.TempDir()
	kept, walked := filepath.Join(root, "real", "kept", "file"), filepath.Join(root, "real", "other", "file")
	writeLeft(t, kept, 0o644)
	writeLeft(t, walked, 0o644)
	if err := os.Symlink(filepath.Join(root, "real"), filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	was := sweepSkipped
	t.Cleanup(func() { sweepSkipped = was })
	sweepSkipped = []string{filepath.Join(root, "link", "kept")}
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	walk.skip = skippedBySweep()
	if err := walk.root(t.Context(), filepath.Join(root, "real")); err != nil {
		t.Fatal(err)
	}
	if absent(kept) {
		t.Error("a place left out was walked under another path")
	}
	if !absent(walked) {
		t.Error("the walk left out more than the place")
	}
}

// A folder macOS keeps from root is left out only when no chat's user can write in it, or reach it;
// any other makes the numbers wait.
func TestAPlaceKeptFromRootIsLeftOnlyWhenNoChatCanWriteThere(t *testing.T) {
	was := inChatsTemp
	t.Cleanup(func() { inChatsTemp = was })
	inChatsTemp = func(path string) bool { return path == "temp of a chat" }
	folder := func(uid, gid uint32, mode uint32) *unix.Stat_t {
		var st unix.Stat_t
		st.Uid, st.Gid = uid, gid
		st.Mode = unix.S_IFDIR
		for bit := range 12 { // the field's type differs between systems
			if mode&(1<<bit) != 0 {
				st.Mode |= 1 << bit
			}
		}
		return &st
	}
	chat := uint32(firstUserID + 3)
	for _, c := range []struct {
		name    string
		st      *unix.Stat_t
		err     error
		path    string
		leftOut bool
	}{
		{"closed to all but root", folder(0, 0, 0o755), unix.EPERM, "", true},
		{"open to everybody", folder(0, 0, 0o777), unix.EPERM, "", false},
		{"of a chat's user", folder(chat, 20, 0o700), unix.EPERM, "", false},
		{"of a chat's group", folder(0, chat, 0o770), unix.EPERM, "", false},
		{"not even seen by root", nil, unix.EPERM, "", true},
		{"not seen, and kept from root for another reason", nil, unix.EACCES, "", false},
		{"of a chat's user, in its own temp", folder(chat, chat, 0o700), unix.EPERM, "temp of a chat", true},
		{"closed to the walk, not kept by macOS", folder(0, 0, 0o755), unix.EACCES, "", false},
	} {
		if got := protectedFromSweep(c.path, c.st, c.err); got != c.leftOut {
			t.Errorf("%s: left out %v, want %v", c.name, got, c.leftOut)
		}
	}
}

// A chat that goes to sleep keeps its number, and with it every file, in the shared places too (a
// clone there has names in the chat's own folder): nothing is walked until the number is given up.
func TestASleepingChatKeepsItsFilesAndTheirOtherNames(t *testing.T) {
	j := withJanitor(t)
	a, _ := onAMac(t)
	layout := a.layout
	if err := os.MkdirAll(layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	number := newChat(t, a, "A")
	shared := t.TempDir()
	useSweep(t, number, shared, layout.Chats())
	wasShared := sharedFolders
	t.Cleanup(func() { sharedFolders = wasShared })
	sharedFolders = []string{shared} // what the clear of a given-up user walks
	kept := filepath.Join(layout.SlotDir("A"), "work", "repo", "object")
	writeLeft(t, kept, 0o644)
	link, left := filepath.Join(shared, "clone-object"), filepath.Join(shared, "left")
	if err := os.Link(kept, link); err != nil {
		t.Fatal(err)
	}
	writeLeft(t, left, 0o644)

	if err := a.RemoveKeepingFiles(t.Context(), "A"); err != nil {
		t.Fatalf("the chat did not go to sleep: %v", err)
	}
	info, err := os.Stat(kept)
	if err != nil || info.Mode().Perm() != 0o644 || info.Size() != int64(len("left by the chat")) {
		t.Fatalf("the sleeping chat's file was changed: %v %v", info, err)
	}
	for _, path := range []string{link, left} {
		if absent(path) {
			t.Errorf("the sleeping chat lost %s", path)
		}
	}
	if len(files.wanting) != 0 {
		t.Errorf("a sleeping chat's number is in the walk: %v", files.wanting)
	}

	if err := a.Remove(t.Context(), "A"); err != nil {
		t.Fatalf("the chat was not removed: %v", err)
	}
	// The walk leaves the chat's own folder to the slot manager, which deletes it next.
	if err := layout.deleteSlotDir(t.Context(), "A"); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{kept, link, left} {
		if !absent(path) {
			t.Errorf("once its number was given up, %s is still there", path)
		}
	}
	if checks := j.withFiles; len(checks) < 2 || !slices.Equal(checks[len(checks)-2:], []bool{false, true}) { // the sleep, then the end
		t.Errorf("the checks looked for files in the shared places: %v, want only when given up", j.withFiles)
	}
}

// A release whose user could not be ended walks nothing: a process still running could make files
// behind the walk, and the number waits anyway.
func TestNoWalkWhileTheUserMayStillRun(t *testing.T) {
	j := withJanitor(t)
	a, _ := onAMac(t)
	if err := os.MkdirAll(a.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	number := newChat(t, a, "A")
	shared := t.TempDir()
	useSweep(t, number, shared, a.layout.Chats())
	left := filepath.Join(shared, "left")
	writeLeft(t, left, 0o644)
	j.failing[number] = errors.New("a process of the user would not end")

	if err := a.Remove(t.Context(), "A"); err == nil {
		t.Fatal("the chat was removed although its user may still run")
	}
	if absent(left) || len(files.wanting) != 0 {
		t.Errorf("the walk ran: left there %v, waiting %v", !absent(left), files.wanting)
	}
}

// releasingMac releases a chat's account for real when its workspace is deleted.
type releasingMac struct{ macLauncher }

func (l releasingMac) Remove(ctx context.Context, workspaceID string) error {
	if err := l.accounts.Remove(ctx, workspaceID); err != nil {
		return err
	}
	return l.stubLauncher.Remove(ctx, workspaceID)
}

// While the walk for a released chat runs, its number stays taken: the deleted workspace keeps its
// record and its link until the release ends, so a new chat gets another number. A restart of the
// service in the middle loses the walk, and the deletion that the service repeats on its start walks
// again before the number is free.
func TestAReleasedNumberStaysTakenWhileItsWalkRunsAndAfterARestart(t *testing.T) {
	withJanitor(t)
	a, _ := onAMac(t)
	if err := os.MkdirAll(a.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	r := newRigAt(t, releasingMac{macLauncher{&stubLauncher{servers: map[string]*httptest.Server{}}, a}}, a.layout)
	r.create(t, "WS1")
	r.runs(t, "WS1")
	number, err := a.number(a.layout.SlotDir("WS1"))
	if err != nil {
		t.Fatal(err)
	}
	shared := t.TempDir()
	useSweep(t, number, shared)
	left := filepath.Join(shared, "left")
	writeLeft(t, left, 0o644)
	wasTry := sweepTryTimeout
	t.Cleanup(func() { sweepTryTimeout = wasTry })
	sweepTryTimeout = 200 * time.Millisecond
	gate := make(chan struct{})
	letGo := sync.OnceFunc(func() { close(gate) })
	t.Cleanup(letGo)
	var slowed atomic.Bool
	sweepWalked = (&walkedLog{then: func(string) {
		if slowed.CompareAndSwap(false, true) {
			<-gate // the first walk is slow
		}
	}}).hook

	if status := r.remove(t, "WS1"); status == http.StatusOK {
		t.Fatal("the workspace was deleted while the walk for its files ran")
	}
	first := files
	first.mu.Lock()
	slow := first.pass
	first.mu.Unlock()
	if slow == nil {
		t.Fatal("no walk runs for the released number")
	}
	// The slow walk is let go when the test ends; it must end before the test's settings are put back.
	t.Cleanup(func() { letGo(); <-slow.done })
	r.create(t, "WS2")
	r.runs(t, "WS2")
	if other, err := a.number(a.layout.SlotDir("WS2")); err != nil || other == number {
		t.Fatalf("a new chat got number %d (%v) while the walk for number %d ran", other, err, number)
	}

	// The service restarts: what it knew of the walk is gone. The first walk never ends. The number's
	// note, which spaces its tries, survives; its next try is due by now.
	note, waiting := a.layout.waiting(number, time.Now())
	if !waiting {
		t.Fatal("the released number has no note that keeps it waiting")
	}
	note.LastTry = note.LastTry.Add(-time.Hour)
	if err := writeNote(a.layout.clearing(number), note); err != nil {
		t.Fatal(err)
	}
	files = newFileSweeper()
	next := newSlotManager(r.layout, r.slots.cp, r.slots.launcher)
	if err := next.adopt(); err != nil {
		t.Fatal(err)
	}
	if next.get("WS1") == nil {
		t.Fatal("the deleted workspace's record did not survive the restart")
	}
	next.settle(context.Background())
	if next.get("WS1") != nil || exists(a.layout.SlotDir("WS1")) {
		t.Fatal("the deletion was not finished after the restart")
	}
	if !absent(left) {
		t.Error("the number was freed without a walk after the restart")
	}
}

// The ended chat's own folder, its home with it, goes when its workspace is deleted (deleteSlotDir,
// vacate), apart from the walk of the shared places: this release walks nothing.
func TestAnEndedMacChatsHomeGoesWithItsFolder(t *testing.T) {
	r := newMacRig(t)
	r.create(t, "WS1")
	r.runs(t, "WS1")
	folder, err := os.Readlink(r.layout.SlotDir("WS1"))
	if err != nil {
		t.Fatal(err)
	}
	notes := filepath.Join(folder, "home", "notes")
	writeLeft(t, notes, 0o600)
	if status := r.remove(t, "WS1"); status != http.StatusOK {
		t.Fatalf("delete: %d", status)
	}
	if !absent(notes) || !absent(folder) {
		t.Errorf("the ended chat's home is still there: %v, its folder: %v", !absent(notes), !absent(folder))
	}
}

// keepingMac records which chats were ended for a sleep.
type keepingMac struct {
	macLauncher
	kept *[]string
}

func (l keepingMac) RemoveKeepingFiles(ctx context.Context, workspaceID string) error {
	*l.kept = append(*l.kept, workspaceID)
	return l.stubLauncher.Remove(ctx, workspaceID)
}

// The slot manager ends a chat that goes to sleep with the launcher's keeping removal, and one that
// ends with its plain one.
func TestOnlyASleepKeepsTheFilesOfAMacChat(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	if err := errors.Join(layout.create(), os.Mkdir(layout.Chats(), 0o711)); err != nil {
		t.Fatal(err)
	}
	var kept []string
	r := newRigAt(t, keepingMac{macLauncher{&stubLauncher{servers: map[string]*httptest.Server{}}, accountLauncher{layout}}, &kept}, layout)
	r.asleep(t, "WS1")
	r.create(t, "OTHER")
	r.runs(t, "OTHER")
	if status := r.remove(t, "OTHER"); status != http.StatusOK {
		t.Fatalf("delete: %d", status)
	}
	if !slices.Equal(kept, []string{"WS1"}) {
		t.Errorf("ended for a sleep: %v, want only WS1", kept)
	}
	// A workspace that woke the chat gives its files back when it ends: they are kept as well.
	r.wake(t, "WS2", "WS1", "proj-WS1")
	r.runs(t, "WS2")
	if status := r.remove(t, "WS2"); status != http.StatusOK || !r.has("WS1", "work/node_modules/big") {
		t.Fatalf("delete the woken workspace: %d", status)
	}
	if !slices.Equal(kept, []string{"WS1", "WS2"}) {
		t.Errorf("ended keeping files: %v, want WS1 and WS2", kept)
	}
	if status := r.remove(t, "WS1"); status != http.StatusOK || !slices.Equal(kept, []string{"WS1", "WS2"}) {
		t.Errorf("the chat's end kept its files: %d %v", status, kept)
	}
}

// sleepingMac ends a Mac chat with the real account launcher, and runs during while a keeping removal
// is under way, between ending the processes and returning.
type sleepingMac struct {
	macLauncher
	during *func()
	fulls  *atomic.Int32
}

func (l sleepingMac) RemoveKeepingFiles(ctx context.Context, workspaceID string) error {
	if err := l.accounts.RemoveKeepingFiles(ctx, workspaceID); err != nil {
		return err
	}
	if *l.during != nil {
		(*l.during)()
	}
	return l.stubLauncher.Remove(ctx, workspaceID)
}

func (l sleepingMac) Remove(ctx context.Context, workspaceID string) error {
	l.fulls.Add(1)
	if err := l.accounts.Remove(ctx, workspaceID); err != nil {
		return err
	}
	return l.stubLauncher.Remove(ctx, workspaceID)
}

func sleepingMacRig(t *testing.T) (*rig, accountLauncher, *func(), *atomic.Int32) {
	t.Helper()
	withJanitor(t)
	a, _ := onAMac(t)
	if err := os.MkdirAll(a.layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	during, fulls := new(func()), new(atomic.Int32)
	r := newRigAt(t, sleepingMac{macLauncher{&stubLauncher{servers: map[string]*httptest.Server{}}, a}, during, fulls}, a.layout)
	return r, a, during, fulls
}

// deletedMeanwhile has SAM delete a workspace while a keeping removal runs, and waits until the
// deletion was recorded; the deletion itself then waits for the slot's lock.
func deletedMeanwhile(t *testing.T, r *rig, workspace string, done chan<- int) func() {
	return func() {
		go func() { done <- r.remove(t, workspace) }()
		eventually(t, workspace+" is marked for deletion", func() bool {
			r.slots.mu.Lock() // get leaves out a sleeping chat's record
			defer r.slots.mu.Unlock()
			slot := r.slots.slots[workspace]
			return slot == nil || (slot.Deleting && !slot.KeepFiles)
		})
	}
}

// A chat that is deleted while it goes to sleep keeps nothing: its files go, and its number only after
// the walk for its user's files elsewhere.
func TestAChatDeletedWhileItGoesToSleepLeavesNoFileBehind(t *testing.T) {
	r, a, during, fulls := sleepingMacRig(t)
	r.create(t, "WS1")
	r.runs(t, "WS1")
	number, err := a.number(a.layout.SlotDir("WS1"))
	if err != nil {
		t.Fatal(err)
	}
	shared := t.TempDir()
	useSweep(t, number, shared)
	left := filepath.Join(shared, "left")
	writeLeft(t, left, 0o644)
	deleted := make(chan int, 1)
	*during = deletedMeanwhile(t, r, "WS1", deleted)

	body := deletion("WS1")
	body["deletionMode"], body["preservationExpiresAt"] = "automatic", time.Now().Add(time.Hour).Format(time.RFC3339Nano)
	call(r.http, "DELETE", "/workspaces/WS1/physical-deletion", r.sam.management(t, "NODE1", "WS1", "user1"), route("WS1"), body)
	if status := <-deleted; status != http.StatusOK {
		t.Fatalf("the deletion: %d", status)
	}
	if fulls.Load() == 0 || !absent(left) {
		t.Errorf("the number was given up without the walk (%d full removals); the file elsewhere is still there: %v", fulls.Load(), !absent(left))
	}
	if r.slots.get("WS1") != nil || r.slots.sleeping("WS1") != nil || exists(a.layout.SlotDir("WS1")) {
		t.Error("the deleted chat kept its record or its files")
	}
}

// A woken workspace gives its files back to the chat it woke from when it ends. When SAM deletes that
// chat meanwhile, nothing takes the files: they go, and the number only after the walk.
func TestAWokenWorkspaceWhoseChatWasDeletedMeanwhileLeavesNoFileBehind(t *testing.T) {
	r, a, during, fulls := sleepingMacRig(t)
	r.asleep(t, "WS1")
	r.wake(t, "WS2", "WS1", "proj-WS1")
	r.runs(t, "WS2")
	number, err := a.number(a.layout.SlotDir("WS2"))
	if err != nil {
		t.Fatal(err)
	}
	shared := t.TempDir()
	useSweep(t, number, shared)
	left := filepath.Join(shared, "left")
	writeLeft(t, left, 0o644)
	deleted := make(chan int, 1)
	*during = deletedMeanwhile(t, r, "WS1", deleted)

	if status := r.remove(t, "WS2"); status != http.StatusOK {
		t.Fatalf("the woken workspace's deletion: %d", status)
	}
	if status := <-deleted; status != http.StatusOK {
		t.Fatalf("the chat's deletion: %d", status)
	}
	if fulls.Load() == 0 || !absent(left) {
		t.Errorf("the number was given up without the walk (%d full removals); the file elsewhere is still there: %v", fulls.Load(), !absent(left))
	}
	for _, id := range []string{"WS1", "WS2"} {
		if r.slots.get(id) != nil || r.slots.sleeping(id) != nil || exists(a.layout.SlotDir(id)) {
			t.Errorf("%s kept its record or its files", id)
		}
	}
}

// A folder on the way to a folder deeper than the walk goes is renamed before the walk reaches the deep
// one again: the check looks at all of the deep folder where it is now.
func TestADeepFolderWhoseWayWasRenamedIsLookedAtInTheCheck(t *testing.T) {
	_, a := chatsLayout(t)
	root := t.TempDir()
	sweeper := useSweep(t, 7, root)
	deep := filepath.Join(root, "a") // the folder the walk leaves for later, which it saw in the walk
	for range sweepMaxDepth {
		deep = filepath.Join(deep, "d")
	}
	if err := os.MkdirAll(deep, 0o755); err != nil {
		t.Fatal(err)
	}
	writeLeft(t, filepath.Join(deep, "left"), 0o644)
	time.Sleep(2 * sweepClockSlack) // so that the folders below "a" count as unchanged since the walk
	var once sync.Once
	sweepWalked = (&walkedLog{then: func(path string) {
		if path == root { // the walk went through the root; the deep folder is reached again next
			once.Do(func() {
				if err := os.Rename(filepath.Join(root, "a"), filepath.Join(root, "b")); err != nil {
					t.Error(err)
				}
			})
		}
	}}).hook

	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Fatalf("the walk did not end clear: %v", err)
	}
	moved := filepath.Join(root, "b", strings.TrimPrefix(deep, filepath.Join(root, "a")))
	if !absent(filepath.Join(moved, "left")) {
		t.Error("the file in the deep folder whose way was renamed is still there")
	}
	if left, err := os.ReadDir(root); err != nil || len(left) != 0 {
		t.Errorf("folders of the user are still there: %d entries (%v)", len(left), err)
	}
}

// A file renamed within its folder between listing the folder and looking at its entries is found
// when the folder is listed again, in the same round.
func TestAFileRenamedWithinItsFolderDuringTheWalkIsFound(t *testing.T) {
	root := t.TempDir()
	writeLeft(t, filepath.Join(root, "x"), 0o644)
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true}) // one walk: no check round to find it later
	var once sync.Once
	walk.listed = func(path string) {
		if path == root {
			once.Do(func() {
				if err := os.Rename(filepath.Join(root, "x"), filepath.Join(root, "y")); err != nil {
					t.Error(err)
				}
			})
		}
	}
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if !absent(filepath.Join(root, "x")) || !absent(filepath.Join(root, "y")) {
		t.Error("the file renamed during the walk is still there")
	}
}

// A file that is renamed within its folder every time the folder is listed is never looked at: the
// number waits rather than counting as clear.
func TestAFileRenamedAtEveryListingKeepsTheNumberWaiting(t *testing.T) {
	_, a := chatsLayout(t)
	root := t.TempDir()
	sweeper := useSweep(t, 7, root)
	wasChecks := sweepMaxChecks
	t.Cleanup(func() { sweepMaxChecks = wasChecks })
	sweepMaxChecks = 2
	folder := root // a folder of the walk's own, which stays
	names := [2]string{filepath.Join(folder, "x"), filepath.Join(folder, "y")}
	writeLeft(t, names[0], 0o644)
	flips := 0
	sweepListed = func(path string) {
		if path == folder {
			if err := os.Rename(names[flips%2], names[(flips+1)%2]); err != nil {
				t.Error(err)
			}
			flips++
		}
	}

	err := sweeper.try(t.Context(), a, 7)
	if err == nil {
		t.Fatalf("the number counts as clear while its file was never looked at (%d renames)", flips)
	}
	if _, cleared := sweeper.cleared[7]; cleared || !strings.Contains(err.Error(), "still being moved") {
		t.Errorf("the number counts as clear, or waits for another reason: %v", err)
	}
}

// Files of one released user that keep turning up hold only that user's number: another number of the
// same pass, of which the last check found nothing, is clear.
func TestFilesOfOneUserMovedAboutHoldOnlyItsNumber(t *testing.T) {
	_, a := chatsLayout(t)
	busy := t.TempDir()
	sweeper := useSweep(t, 8, busy) // number 8's user owns the files made here; number 7's owns none
	wasChecks := sweepMaxChecks
	t.Cleanup(func() { sweepMaxChecks = wasChecks })
	sweepMaxChecks = 2
	made := 0
	sweepWalked = (&walkedLog{then: func(path string) {
		if path == busy {
			made++
			writeLeft(t, filepath.Join(busy, fmt.Sprintf("moved-%d", made)), 0o644)
		}
	}}).hook
	sweeper.mu.Lock()
	sweeper.wanting[7] = time.Now().Add(-time.Second) // its release asked first, and waits for this pass
	sweeper.mu.Unlock()

	err := sweeper.try(t.Context(), a, 8)
	if err == nil || !strings.Contains(err.Error(), "still being moved") {
		t.Fatalf("number 8 did not wait: %v", err)
	}
	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Errorf("number 7, of which nothing was found, waits too: %v", err)
	}
}

// A file of the user that had no other name when the walk looked can get one before its name here
// goes: whatever it holds is gone all the same.
func TestAFileGivenAnotherNameJustBeforeItGoesIsEmpty(t *testing.T) {
	root, elsewhere := t.TempDir(), t.TempDir()
	path := filepath.Join(root, "left")
	writeLeft(t, path, 0o644)
	other := filepath.Join(elsewhere, "other")
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	walk.unlinking = func(p string) {
		if p == path {
			if err := os.Link(path, other); err != nil {
				t.Error(err)
			}
		}
	}
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(other)
	if err != nil || !absent(path) {
		t.Fatalf("the walk did not take the name away, or the other name went: %v", err)
	}
	if info.Size() != 0 || info.Mode().Perm() != 0 {
		t.Errorf("the file under its other name has %d bytes and mode %o, want empty and closed", info.Size(), info.Mode().Perm())
	}
}

// A folder of a released user renamed between the walk going through it and its removal proves
// nothing in this round: the pass does not end on it, and the next check finds it under its new name.
func TestAFolderRenamedJustBeforeItGoesIsMissedThisRound(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "made")
	if err := os.Mkdir(path, 0o755); err != nil {
		t.Fatal(err)
	}
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	walk.unlinking = func(p string) {
		if p == path {
			if err := os.Rename(path, filepath.Join(root, "moved")); err != nil {
				t.Error(err)
			}
		}
	}
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if walk.missed == 0 {
		t.Error("a folder renamed just before it went does not keep the round from proving anything")
	}
	if absent(filepath.Join(root, "moved")) {
		t.Fatal("the folder went under its new name in the same round: the test proves nothing")
	}
}

// A folder whose access list could not be removed is not taken away: it stays the user's, and stuck,
// so the next pass tries all of it again, where a folder that is root's already would be passed by.
func TestAFolderWhoseAccessListStaysIsNotTakenAway(t *testing.T) {
	wasRoot, wasGroup, wasDrop := rootUID, rootGID, dropACL
	t.Cleanup(func() { rootUID, rootGID, dropACL = wasRoot, wasGroup, wasDrop })
	rootUID, rootGID = os.Getuid(), os.Getgid()
	dropACL = func(int) error { return unix.EPERM }
	root := t.TempDir()
	folder := filepath.Join(root, "made")
	others := filepath.Join(folder, "others") // stands in for files the walk must leave: it is left out
	if err := os.MkdirAll(others, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(folder, 0o755) })
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	walk.skip = func(path string, _ *unix.Stat_t) bool { return path == others }
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	var st unix.Stat_t
	if err := unix.Lstat(folder, &st); err != nil {
		t.Fatal(err)
	}
	if isTakenAway(&st) {
		t.Error("a folder that kept its access list was taken away, so no later pass looks at it again")
	}
	if tally := walk.tally[uint32(os.Getuid())]; tally == nil || tally.stuckN == 0 {
		t.Error("a folder that kept its access list is not stuck")
	}
}

// A call the walk and the list make on a name can be interrupted (EINTR), as on a cloud service's
// folder in an owner's home: it is made again, so one interruption keeps no number waiting, and a
// folder interrupted at every try still counts as one the walk could not look into.
func TestAnInterruptedCallIsMadeAgain(t *testing.T) {
	interrupt := func(t *testing.T, target string, times int) {
		t.Helper()
		wasOpen, wasStat := walkOpenat, walkFstatat
		t.Cleanup(func() { walkOpenat, walkFstatat = wasOpen, wasStat })
		opened, statted := 0, 0
		walkOpenat = func(dir int, name string, flags int, mode uint32) (int, error) {
			if name == target && opened < times {
				opened++
				return -1, unix.EINTR
			}
			return unix.Openat(dir, name, flags, mode)
		}
		walkFstatat = func(dir int, name string, st *unix.Stat_t, flags int) error {
			if name == target && statted < times {
				statted++
				return unix.EINTR
			}
			return unix.Fstatat(dir, name, st, flags)
		}
	}
	setup := func(t *testing.T) (*fileSweeper, accountLauncher, string) {
		t.Helper()
		_, a := chatsLayout(t)
		sweeper := useSweep(t, 7, t.TempDir())
		volume := t.TempDir()
		inventoryRoot = volume
		open := filepath.Join(volume, "srv", "drop")
		writeLeft(t, filepath.Join(open, "deep", "left"), 0o644)
		if err := os.Chmod(open, 0o777); err != nil {
			t.Fatal(err)
		}
		return sweeper, a, open
	}
	t.Run("once", func(t *testing.T) {
		sweeper, a, open := setup(t)
		interrupt(t, "srv", 1)
		if err := sweeper.try(t.Context(), a, 7); err != nil {
			t.Fatalf("one interruption kept the number waiting: %v", err)
		}
		if !absent(filepath.Join(open, "deep")) {
			t.Error("what the chat left below the interrupted folder is still there")
		}
	})
	t.Run("a removal, once", func(t *testing.T) {
		sweeper, a, open := setup(t)
		was := walkUnlinkat
		t.Cleanup(func() { walkUnlinkat = was })
		interrupted := map[string]bool{}
		walkUnlinkat = func(dir int, name string, flags int) error {
			if (name == "left" || name == "deep") && !interrupted[name] {
				interrupted[name] = true
				return unix.EINTR // nothing removed
			}
			return unix.Unlinkat(dir, name, flags)
		}
		if err := sweeper.try(t.Context(), a, 7); err != nil {
			t.Fatalf("one interrupted removal kept the number waiting: %v", err)
		}
		if !interrupted["left"] || !interrupted["deep"] || !absent(filepath.Join(open, "deep")) {
			t.Errorf("interrupted %v; the file and its folder are gone: %v", interrupted, absent(filepath.Join(open, "deep")))
		}
	})
	t.Run("at every try", func(t *testing.T) {
		sweeper, a, _ := setup(t)
		interrupt(t, "srv", sweepEINTRTries*4)
		err := sweeper.try(t.Context(), a, 7)
		if err == nil || !strings.Contains(err.Error(), "interrupted system call") {
			t.Errorf("a folder interrupted at every try: %v, want the number waiting on it", err)
		}
	})
}

// A folder of /private/var/folders whose owner cannot be read is walked rather than left out unseen:
// an interrupted look is made again, and another failure keeps it as a root, which the walk then
// reports. One that is gone, or belongs to a user that is not a chat's, is left out.
func TestATempFolderWhoseOwnerCannotBeReadIsStillWalked(t *testing.T) {
	base := t.TempDir()
	for _, name := range []string{"chat", "blocked", "gone", "other", "interrupted"} {
		if err := os.MkdirAll(filepath.Join(base, "aa", name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(base, "afile"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	closed := os.Geteuid() != 0 // root reads a folder whatever its mode
	if closed {
		if err := os.Mkdir(filepath.Join(base, "bb"), 0); err != nil {
			t.Fatal(err)
		}
	}
	wasBase, wasStat := chatsTemp, walkFstatat
	t.Cleanup(func() { chatsTemp, walkFstatat = wasBase, wasStat })
	chatsTemp = base
	interrupted := false
	walkFstatat = func(dir int, name string, st *unix.Stat_t, flags int) error {
		switch filepath.Base(name) {
		case "chat":
			*st = unix.Stat_t{Mode: unix.S_IFDIR | 0o700, Uid: firstUserID + 3}
			return nil
		case "interrupted":
			if !interrupted {
				interrupted = true
				return unix.EINTR
			}
			*st = unix.Stat_t{Mode: unix.S_IFDIR | 0o700, Uid: 501}
			return nil
		case "blocked":
			return unix.EACCES
		case "gone":
			return unix.ENOENT
		}
		return unix.Fstatat(dir, name, st, flags)
	}
	want := map[string]bool{filepath.Join(base, "aa", "chat"): true, filepath.Join(base, "aa", "blocked"): true}
	if closed {
		want[filepath.Join(base, "bb")] = true // a level that cannot be read is a root itself
	}
	got := map[string]bool{}
	for _, root := range chatsTempFolders() {
		got[root] = true
	}
	if !maps.Equal(got, want) || !interrupted {
		t.Errorf("roots %v (interrupted %v), want %v", got, interrupted, want)
	}
	if roots := sweepRoots(accountLauncher{layout: Layout{Root: t.TempDir()}}); !slices.Contains(roots, filepath.Join(base, "aa", "chat")) {
		t.Errorf("the walk's roots %v leave out the chat's temp folder", roots)
	}
}
