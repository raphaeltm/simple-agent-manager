package machine

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// The walk of a release leaves the chat's own folder to the slot manager, which deletes it next: its
// home has folders macOS lets no service delete, which would otherwise keep the number waiting. The
// folders of other chats are still walked.
func TestTheWalkLeavesTheReleasedChatsOwnFolderToTheSlotManager(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root removes from any folder")
	}
	withJanitor(t)
	a, _ := onAMac(t)
	layout := a.layout
	if err := os.MkdirAll(layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	number := newChat(t, a, "A")
	newChat(t, a, "B")
	useSweep(t, number, layout.Chats())
	kept := filepath.Join(layout.SlotDir("A"), "home", "Pictures")
	writeLeft(t, filepath.Join(kept, "photo"), 0o644)
	if err := os.Chmod(kept, 0o500); err != nil { // stands in for a folder macOS keeps from the service
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(kept, 0o755) })
	inOther := filepath.Join(layout.SlotDir("B"), "home", "left")
	writeLeft(t, inOther, 0o644)

	if err := a.Remove(t.Context(), "A"); err != nil {
		t.Fatalf("the chat was not removed: %v", err)
	}
	if _, waiting := layout.waiting(number, time.Now()); waiting {
		t.Error("the number waits for its own chat's folder")
	}
	if absent(filepath.Join(kept, "photo")) {
		t.Error("the walk went into the released chat's own folder")
	}
	if !absent(inOther) {
		t.Error("the walk left the released user's file in another chat's folder")
	}
}

// A folder macOS keeps even from root in the Library of a chat's home is left out only while it, and
// every folder from the chat's folder down to it, is that chat's own and closed to everybody else.
func TestAGuardedFolderInAChatsLibraryIsLeftOutOnlyWhileClosed(t *testing.T) {
	chats := t.TempDir()
	useSweep(t, 3, chats)
	home := filepath.Join(chats, "3", "home")
	guarded := filepath.Join(home, "Library", "Containers", "app")
	other := filepath.Join(home, "notLibrary", "x", "y")
	for _, dir := range []string{guarded, other} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	elsewhere := filepath.Join(chats, "4", "home", "Library", "Containers", "app") // number 4 is not this user's
	if err := os.MkdirAll(elsewhere, 0o700); err != nil {
		t.Fatal(err)
	}
	look := func(path string) bool {
		var st unix.Stat_t
		if err := unix.Lstat(path, &st); err != nil {
			t.Fatal(err)
		}
		return inClosedLibrary(chats, path, &st)
	}
	if !look(guarded) {
		t.Error("a guarded folder of the chat's own, closed all the way, is not left out")
	}
	if look(other) || look(elsewhere) {
		t.Error("a folder that is not in the Library, or not the chat's own, is left out")
	}
	for _, opened := range []string{filepath.Join(chats, "3"), home, filepath.Join(home, "Library"), guarded} {
		if err := os.Chmod(opened, 0o755); err != nil {
			t.Fatal(err)
		}
		if look(guarded) {
			t.Errorf("the guarded folder is left out while %s is open to others", strings.TrimPrefix(opened, chats))
		}
		if err := os.Chmod(opened, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// protectedIn asks this only of a folder macOS kept from the walk itself.
	var st unix.Stat_t
	if err := unix.Lstat(guarded, &st); err != nil || protectedIn(chats)(guarded, &st, unix.EACCES) {
		t.Errorf("a folder closed by its mode alone is left out (%v)", err)
	}
}

// Listing a folder again does not go again into the folders an earlier listing of it went into: the
// work of a walk in which entries keep going does not multiply with the depth.
func TestAFolderListedAgainIsNotWalkedAgainBelow(t *testing.T) {
	root := t.TempDir()
	deepest := root
	for i := range 5 {
		deepest = filepath.Join(deepest, "level"+strconv.Itoa(i))
	}
	if err := os.MkdirAll(deepest, 0o755); err != nil {
		t.Fatal(err)
	}
	// In every folder a file of another user changes its name each time the folder is listed.
	for dir := deepest; ; dir = filepath.Dir(dir) {
		writeLeft(t, filepath.Join(dir, "ghost-a"), 0o644)
		if dir == root {
			break
		}
	}
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()) + 1: true})
	walk.listed = func(path string) {
		a, b := filepath.Join(path, "ghost-a"), filepath.Join(path, "ghost-b")
		if os.Rename(a, b) != nil {
			_ = os.Rename(b, a)
		}
	}
	log := &walkedLog{}
	walk.walked = log.hook
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if n := log.count(deepest); n != 1 {
		t.Errorf("the deepest folder was walked %d times, want once", n)
	}
	if walk.missed == 0 {
		t.Error("entries that went at every listing were not counted as missed")
	}
}

// A file renamed after the walk looked at it and before its name goes is found when its folder is
// listed again.
func TestAFileRenamedJustBeforeItsNameGoesIsFound(t *testing.T) {
	root := t.TempDir()
	first, second := filepath.Join(root, "first"), filepath.Join(root, "second")
	writeLeft(t, first, 0o644)
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	var once sync.Once
	walk.unlinking = func(path string) {
		if path == first {
			once.Do(func() {
				if err := os.Rename(first, second); err != nil {
					t.Error(err)
				}
			})
		}
	}
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if !absent(first) || !absent(second) {
		t.Error("the file renamed just before its name went is still there")
	}
}

// The folders on the way to one deeper than the walk keeps open are left like any other once it has
// been walked: a folder of the user that keeps files of others is taken away there too.
func TestTheFoldersOnTheWayToADeepFolderAreTakenAwayToo(t *testing.T) {
	wasRoot, wasGroup, wasSkipped := rootUID, rootGID, sweepSkipped
	t.Cleanup(func() { rootUID, rootGID, sweepSkipped = wasRoot, wasGroup, wasSkipped })
	rootUID, rootGID = os.Getuid(), os.Getgid()
	_, a := chatsLayout(t)
	root := t.TempDir()
	sweeper := useSweep(t, 7, root)
	top := filepath.Join(root, "a")
	deep := top
	for range sweepMaxDepth {
		deep = filepath.Join(deep, "d")
	}
	others := filepath.Join(deep, "others") // stands in for files the walk must leave: it is left out
	writeLeft(t, filepath.Join(others, "file"), 0o644)
	sweepSkipped = []string{others}
	t.Cleanup(func() {
		for dir := deep; strings.HasPrefix(dir, top); dir = filepath.Dir(dir) {
			_ = os.Chmod(dir, 0o755)
		}
	})

	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Fatalf("the walk did not end clear: %v", err)
	}
	for _, dir := range []string{top, deep} {
		info, err := os.Lstat(dir)
		if err != nil {
			t.Fatal(err)
		}
		if got := info.Mode().Perm(); got != 0o505 {
			t.Errorf("%s has mode %o, want it taken away (505)", strings.TrimPrefix(dir, root), got)
		}
	}
}

// A pass that does not end within sweepPassTimeout stops, and its numbers wait with that reason.
func TestAPassThatRunsOutOfTimeKeepsTheNumberWaiting(t *testing.T) {
	was := sweepPassTimeout
	t.Cleanup(func() { sweepPassTimeout = was })
	sweepPassTimeout = time.Nanosecond
	_, a := chatsLayout(t)
	root := t.TempDir()
	sweeper := useSweep(t, 7, root)
	left := filepath.Join(root, "left")
	writeLeft(t, left, 0o644)
	err := sweeper.try(t.Context(), a, 7)
	for i := 0; i < 50 && err != nil && !strings.Contains(err.Error(), "did not end within"); i++ {
		time.Sleep(20 * time.Millisecond) // the first try may stop waiting before the pass stops
		err = sweeper.try(t.Context(), a, 7)
	}
	if err == nil || !strings.Contains(err.Error(), "did not end within") {
		t.Fatalf("the number does not wait for a pass that ran out of time: %v", err)
	}
}

// A folder deeper than sweepDepthLimit is one the walk cannot look into: the numbers wait, with it named.
func TestAFolderDeeperThanTheLimitKeepsTheNumberWaiting(t *testing.T) {
	_, a := chatsLayout(t)
	root := t.TempDir()
	sweeper := useSweep(t, 7, root)
	was := sweepDepthLimit
	t.Cleanup(func() { sweepDepthLimit = was })
	// The limit is checked where a folder is put aside as too deep to go into at once.
	sweepDepthLimit = strings.Count(root, string(filepath.Separator)) + sweepMaxDepth
	deep := root
	for range sweepMaxDepth + 1 {
		deep = filepath.Join(deep, "d")
	}
	writeLeft(t, filepath.Join(deep, "left"), 0o644)

	err := sweeper.try(t.Context(), a, 7)
	if err == nil || !strings.Contains(err.Error(), "could not look") {
		t.Fatalf("the number does not wait for a folder deeper than the limit: %v", err)
	}
	if absent(filepath.Join(deep, "left")) {
		t.Error("the walk went deeper than its limit")
	}
}

// A clear before a new chat gets a number takes away only the name of a file that has others, which
// may be a file a sleeping chat keeps; it neither empties nor closes it.
func TestTheClearBeforeANewChatOnlyTakesTheNameOfAFileWithOthers(t *testing.T) {
	shared, elsewhere := t.TempDir(), t.TempDir()
	was := sharedFolders
	t.Cleanup(func() { sharedFolders = was })
	sharedFolders = []string{shared}
	kept := filepath.Join(elsewhere, "kept")
	writeLeft(t, kept, 0o644)
	name := filepath.Join(shared, "name")
	if err := os.Link(kept, name); err != nil {
		t.Fatal(err)
	}
	if err := sweepShared(t.Context(), os.Getuid()); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(kept)
	if err != nil || !absent(name) {
		t.Fatalf("the name in the shared place is still there, or the other went: %v", err)
	}
	if info.Size() == 0 || info.Mode().Perm() != 0o644 {
		t.Errorf("the file's other name is %v with %d bytes, want it as it was", info.Mode(), info.Size())
	}
}

// A folder with more entries than one batch of the listing is walked to its end in one pass.
func TestAFolderWithMoreEntriesThanABatchIsWalkedToItsEnd(t *testing.T) {
	_, a := chatsLayout(t)
	root := t.TempDir()
	sweeper := useSweep(t, 7, root)
	full := filepath.Join(root, "full")
	if err := os.MkdirAll(full, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := range sweepBatch + 100 {
		if err := os.WriteFile(filepath.Join(full, strconv.Itoa(i)), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Fatalf("the walk did not end clear: %v", err)
	}
	if !absent(full) {
		entries, _ := os.ReadDir(full)
		t.Errorf("%d entries of the user are still there", len(entries))
	}
}
