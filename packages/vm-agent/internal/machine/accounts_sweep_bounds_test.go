package machine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// The walk of a release goes into the chat's own folder too, which the slot manager deletes next:
// files of the user go from it, but its folders stay. The folders of other chats are walked as ever.
func TestTheWalkLeavesTheFoldersOfTheReleasedChatsOwnFolderToTheSlotManager(t *testing.T) {
	withJanitor(t)
	a, _ := onAMac(t)
	layout := a.layout
	if err := os.MkdirAll(layout.Slots(), 0o755); err != nil {
		t.Fatal(err)
	}
	number := newChat(t, a, "A")
	newChat(t, a, "B")
	useSweep(t, number, layout.Chats())
	own := filepath.Join(layout.Chats(), strconv.Itoa(number), "home", "notes", "todo")
	writeLeft(t, own, 0o644)
	inOther := filepath.Join(layout.SlotDir("B"), "home", "left")
	writeLeft(t, inOther, 0o644)
	var seen []string
	sweepLooked = func(path string) { seen = append(seen, path) }

	if err := a.Remove(t.Context(), "A"); err != nil {
		t.Fatalf("the chat was not removed: %v", err)
	}
	if _, waiting := layout.waiting(number, time.Now()); waiting {
		t.Error("the number waits for its own chat's folder")
	}
	if !slices.Contains(seen, filepath.Dir(own)) {
		t.Error("the walk did not go into the released chat's own folder")
	}
	if !absent(inOther) {
		t.Error("the walk left the released user's file in another chat's folder")
	}
}

// A folder in the released chat's own folder that the walk cannot look into keeps the number waiting,
// as anywhere: others may have put files there, and the chat's folder may outlive the pass.
func TestAFolderTheWalkCannotLookIntoInTheChatsOwnFolderKeepsTheNumberWaiting(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root opens any folder")
	}
	layout, a := chatsLayout(t)
	sweeper := useSweep(t, 3, layout.Chats())
	closed := filepath.Join(layout.Chats(), "3", "home", "shared")
	writeLeft(t, filepath.Join(closed, "left"), 0o644)
	if err := os.Chmod(closed, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(closed, 0o755) })

	err := sweeper.try(t.Context(), a, 3)
	if err == nil || !strings.Contains(err.Error(), closed) {
		t.Fatalf("the number does not wait for a folder in its chat's folder the walk could not look into: %v", err)
	}
}

// Two numbers released in one pass: what one chat's user made in the folder of the other, files and
// folders, goes as anywhere. Only the other chat's own folders, and its folder, stay for its release.
func TestWhatOneReleasedChatMadeInTheFolderOfAnotherReleasedInThePassGoes(t *testing.T) {
	layout, a := chatsLayout(t)
	sweeper := useSweep(t, 3, layout.Chats())
	chat := filepath.Join(layout.Chats(), "4")
	made := filepath.Join(chat, "home", "made")
	left := filepath.Join(made, "left")
	writeLeft(t, left, 0o644)
	sweeper.wanting[4] = time.Now().Add(-time.Minute) // number 4's release asked first, and waits too

	if err := sweeper.try(t.Context(), a, 3); err != nil {
		t.Fatalf("the number waits: %v", err)
	}
	if !absent(left) || !absent(made) {
		t.Error("what the released user made stays in the folder of another chat released in the same pass")
	}
	if absent(chat) {
		t.Error("the walk removed the folder of another chat released in the same pass")
	}
}

// Only below a released chat's own folder are the users' folders left standing: the walk leaves that
// folder as it was when it comes back up, for the folders beside it and for a deep one below it.
func TestOnlyTheReleasedChatsOwnFolderKeepsTheUsersFolders(t *testing.T) {
	layout, a := chatsLayout(t)
	sweeper := useSweep(t, 3, layout.Chats())
	inOwn := filepath.Join(layout.Chats(), "3", "home", "made")
	deepInOwn := filepath.Join(layout.Chats(), "3", "home", "deep")
	for range sweepMaxDepth + 2 {
		deepInOwn = filepath.Join(deepInOwn, "d")
	}
	var beside []string
	for i := range 12 { // so that some come after the chat's own folder, in any order of listing
		beside = append(beside, filepath.Join(layout.Chats(), strconv.Itoa(10+i), "home", "made"))
	}
	for _, dir := range append([]string{inOwn, deepInOwn}, beside...) {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	if err := sweeper.try(t.Context(), a, 3); err != nil {
		t.Fatalf("the number waits: %v", err)
	}
	for _, dir := range []string{inOwn, deepInOwn} {
		if absent(dir) {
			t.Errorf("the walk removed %s in the released chat's own folder", strings.TrimPrefix(dir, layout.Chats()))
		}
	}
	for _, dir := range beside {
		if !absent(dir) {
			t.Errorf("the walk left the released user's folder %s beside the chat's own folder", strings.TrimPrefix(dir, layout.Chats()))
		}
	}
}

// A file macOS keeps from the walk (EPERM) in a folder it keeps from everybody else, as in a chat's
// Library, is left as vacate leaves it, not stuck; one with a name elsewhere, or in a folder others
// can get to, is stuck.
func TestAFileMacOSKeepsFromTheWalkIsLeftOnlyWhereNobodyElseGetsAtIt(t *testing.T) {
	was, wasRoot, wasGroup := openEntryAt, rootUID, rootGID
	t.Cleanup(func() { openEntryAt, rootUID, rootGID = was, wasRoot, wasGroup })
	rootUID, rootGID = os.Getuid(), os.Getgid() // the folders that keep the files are taken away
	openEntryAt = func(dir int, name string, flags int, mode uint32) (int, error) {
		if strings.HasPrefix(name, "kept") {
			return -1, unix.EPERM // how macOS refuses root a file it guards
		}
		return was(dir, name, flags, mode)
	}
	root := t.TempDir()
	guarded, open := filepath.Join(root, "guarded"), filepath.Join(root, "open")
	writeLeft(t, filepath.Join(guarded, "kept"), 0o644)
	writeLeft(t, filepath.Join(guarded, "kept-twice"), 0o644)
	if err := os.Link(filepath.Join(guarded, "kept-twice"), filepath.Join(t.TempDir(), "other")); err != nil {
		t.Fatal(err)
	}
	writeLeft(t, filepath.Join(open, "kept"), 0o644)
	t.Cleanup(func() { _, _ = os.Chmod(guarded, 0o755), os.Chmod(open, 0o755) })
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	walk.protected = func(path string, _ *unix.Stat_t, err error) bool {
		return path == guarded && errors.Is(err, unix.EPERM)
	}
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(walk.skipped, filepath.Join(guarded, "kept")) {
		t.Errorf("a guarded file in a guarded folder is not left out: skipped %v", walk.skipped)
	}
	tally := walk.tally[uint32(os.Getuid())]
	if tally == nil || tally.stuckN != 2 {
		t.Fatalf("want the file with a name elsewhere and the one in an open folder stuck, got %+v", tally)
	}
	for _, path := range []string{filepath.Join(guarded, "kept-twice"), filepath.Join(open, "kept")} {
		if !slices.ContainsFunc(tally.stuck, func(s string) bool { return strings.HasPrefix(s, path+":") }) {
			t.Errorf("%s is not stuck: %v", path, tally.stuck)
		}
	}
}

// A file of a released chat in its own folder that has a second name elsewhere is closed to all and
// emptied, as anywhere else: the slot manager only takes the names in the chat's folder away.
func TestAFileInTheReleasedChatsOwnFolderWithANameElsewhereIsEmptied(t *testing.T) {
	layout, a := chatsLayout(t)
	sweeper := useSweep(t, 3, layout.Chats())
	inHome := filepath.Join(layout.Chats(), "3", "home", "secret")
	writeLeft(t, inHome, 0o644)
	elsewhere := filepath.Join(t.TempDir(), "kept") // a folder the walk does not go to
	if err := os.Link(inHome, elsewhere); err != nil {
		t.Fatal(err)
	}

	if err := sweeper.try(t.Context(), a, 3); err != nil {
		t.Fatalf("the number waits: %v", err)
	}
	info, err := os.Lstat(elsewhere)
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() != 0 || info.Mode().Perm() != 0 {
		t.Errorf("the file kept elsewhere is %d bytes with mode %v, want empty and closed to all", info.Size(), info.Mode().Perm())
	}
	if !absent(inHome) {
		t.Error("the file's name in the chat's own folder stays")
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
	if !look(filepath.Join(home, "Library")) {
		t.Error("the chat's closed Library, where macOS guards some files too, is not left out")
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

// A walk that macOS keeps out of a folder in another chat's Library (EPERM) leaves it out while the
// folder and the way to it are that chat's own and closed, and is blind to it once one of them is open
// to others. Only root can give the folders to a chat's user; no test can make macOS refuse root, so
// the walk is told it was refused (the live check after an Xcode chat sees the refusal itself).
func TestAWalkLeavesOutAGuardedFolderOfAChatOnlyWhileItIsClosed(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("only root can give folders to a chat's user")
	}
	chats := t.TempDir()
	home := filepath.Join(chats, "3", "home")
	guarded := filepath.Join(home, "Library", "Containers", "app")
	if err := os.MkdirAll(guarded, 0o700); err != nil {
		t.Fatal(err)
	}
	owner := int(sweepUserOf(3))
	for dir := guarded; dir != chats; dir = filepath.Dir(dir) {
		if err := os.Chown(dir, owner, owner); err != nil {
			t.Fatal(err)
		}
	}
	var st unix.Stat_t
	if err := unix.Lstat(guarded, &st); err != nil {
		t.Fatal(err)
	}
	walk := newSweepWalk(sweepUsers{})
	walk.protected = protectedIn(chats)
	walk.couldNotLook(guarded, &st, unix.EPERM)
	if len(walk.skipped) != 1 || len(walk.blind) != 0 {
		t.Errorf("a guarded folder closed all the way: skipped %v, blind %v; want it left out", walk.skipped, walk.blind)
	}
	if err := os.Chmod(home, 0o755); err != nil {
		t.Fatal(err)
	}
	walk.couldNotLook(guarded, &st, unix.EPERM)
	if len(walk.blind) != 1 {
		t.Errorf("a guarded folder others can get to is left out: blind %v", walk.blind)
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

// The folders of a released user on the way to folders more than twice sweepMaxDepth deep are left
// deepest first, so each is empty by its turn and goes, instead of being taken away while a deeper one
// is still in it.
func TestTheFoldersAboveTwoDeepParcelsAreLeftDeepestFirst(t *testing.T) {
	wasRoot, wasGroup := rootUID, rootGID
	t.Cleanup(func() { rootUID, rootGID = wasRoot, wasGroup })
	rootUID, rootGID = os.Getuid(), os.Getgid()
	_, a := chatsLayout(t)
	root := t.TempDir()
	sweeper := useSweep(t, 7, root)
	top := filepath.Join(root, "a")
	deep := top
	for range 2*sweepMaxDepth + 3 {
		deep = filepath.Join(deep, "d")
	}
	writeLeft(t, filepath.Join(deep, "left"), 0o644)

	if err := sweeper.try(t.Context(), a, 7); err != nil {
		t.Fatalf("the walk did not end clear: %v", err)
	}
	if !absent(top) {
		t.Error("a folder of the released user was taken away before the deeper folders in it were gone")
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
	withJanitor(t)
	_, a := chatsLayout(t)
	shared, elsewhere := t.TempDir(), t.TempDir()
	was := sharedFolders
	t.Cleanup(func() { sharedFolders = was })
	sharedFolders = []string{shared}
	useSweep(t, 0, shared) // the first number, the one the new chat gets, is this test's user
	walked := &walkedLog{}
	sweepWalked = walked.hook
	kept := filepath.Join(elsewhere, "kept")
	writeLeft(t, kept, 0o644)
	name := filepath.Join(shared, "name")
	if err := os.Link(kept, name); err != nil {
		t.Fatal(err)
	}
	if number := newChat(t, a, "A"); number != 0 {
		t.Fatalf("the new chat got number %d, want 0", number)
	}
	info, err := os.Stat(kept)
	if err != nil || !absent(name) {
		t.Fatalf("the name in the shared place is still there, or the other went: %v", err)
	}
	if info.Size() == 0 || info.Mode().Perm() != 0o644 {
		t.Errorf("the file's other name is %v with %d bytes, want it as it was", info.Mode(), info.Size())
	}
	if walked.count(shared) == 0 {
		t.Error("the clear before the new chat did not walk the shared folders below their top level")
	}
}

// The walk of the shared folders before a new chat, deeper than the clear of their top level, also
// only takes the name away of a file of the user that has others: those may be a sleeping chat's.
func TestTheWalkOfTheSharedFoldersBeforeANewChatOnlyTakesTheName(t *testing.T) {
	shared, elsewhere := t.TempDir(), t.TempDir()
	was := sharedFolders
	t.Cleanup(func() { sharedFolders = was })
	sharedFolders = []string{shared}
	kept := filepath.Join(elsewhere, "kept")
	writeLeft(t, kept, 0o644)
	name := filepath.Join(shared, "deeper", "name")
	if err := os.MkdirAll(filepath.Dir(name), 0o755); err != nil {
		t.Fatal(err)
	}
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

// A folder with more entries than one batch of the listing is walked to its end in one walk, without
// the checks after it, which would otherwise find the rest.
func TestAFolderWithMoreEntriesThanABatchIsWalkedToItsEnd(t *testing.T) {
	root := t.TempDir()
	full := filepath.Join(root, "full")
	if err := os.MkdirAll(full, 0o755); err != nil {
		t.Fatal(err)
	}
	for i := range sweepBatch + 100 {
		if err := os.WriteFile(filepath.Join(full, strconv.Itoa(i)), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if !absent(full) {
		entries, _ := os.ReadDir(full)
		t.Errorf("%d entries of the user are still there after one walk", len(entries))
	}
}

// The walk's bounds are settings: an empty, zero, malformed or out-of-range value keeps the default,
// and a try never waits longer than the whole release may take.
func TestTheWalksBoundsKeepTheirDefaultsForABadValue(t *testing.T) {
	read := map[string]func(string) time.Duration{
		"try":  sweepTryTimeoutSetting,
		"pass": sweepPassTimeoutSetting,
		"list": inventoryTimeoutSetting,
	}
	defaults := map[string]time.Duration{"try": defaultSweepTryTimeout, "pass": defaultSweepPassTimeout, "list": defaultInventoryTimeout}
	for name, setting := range read {
		for _, bad := range []string{"", "0", "0s", "-5m", "soon", "25h"} {
			if got := setting(bad); got != defaults[name] {
				t.Errorf("%s bound %q: %v, want the default %v", name, bad, got, defaults[name])
			}
		}
		if got := setting("90s"); got != 90*time.Second {
			t.Errorf("%s bound 90s: %v", name, got)
		}
	}
	if got := sweepTryTimeoutSetting("10m"); got != containerRemoveTimeout {
		t.Errorf("a try waits %v for the walk, longer than the whole release (%v)", got, containerRemoveTimeout)
	}
}

// A number retired while its release still waited for the walk leaves the walk with it. Should its
// owner put it back in use, the next chat with it keeps its files through the walks of other releases.
// Both ways to retirement: the hour runs out in the release, or the number was retired already.
func TestANumberPutBackInUseAfterItWasRetiredKeepsItsNewChatsFiles(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root opens any folder")
	}
	for name, retire := range map[string]func(t *testing.T, a accountLauncher, number int){
		"the hour runs out": func(t *testing.T, a accountLauncher, number int) {
			timePasses(t, a.layout, number, clearRetireAfter)
			if err := a.Remove(t.Context(), "A"); err != nil || !a.layout.isRetired(number) {
				t.Fatalf("the number was not retired: %v", err)
			}
		},
		"retired already": func(t *testing.T, a accountLauncher, number int) {
			if err := a.layout.retire(number, errors.New("found by hand"), time.Now()); err != nil {
				t.Fatal(err)
			}
			if err := a.Remove(t.Context(), "A"); err != nil {
				t.Fatalf("the chat of a retired number did not go: %v", err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			j := withJanitor(t)
			a, _ := onAMac(t)
			layout := a.layout
			if err := os.MkdirAll(layout.Slots(), 0o755); err != nil {
				t.Fatal(err)
			}
			number := newChat(t, a, "A")
			root := t.TempDir()
			sweeper := useSweep(t, number, root)
			closed := filepath.Join(root, "closed") // the walk cannot look there, so its release waits
			writeLeft(t, filepath.Join(closed, "file"), 0o644)
			if err := os.Chmod(closed, 0); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(closed, 0o755) })
			j.stuck[number] = true
			j.plant(number, "a job for cron") // something the user made, which retires the number in time
			if err := a.Remove(t.Context(), "A"); err == nil {
				t.Fatal("the chat was removed")
			}
			retire(t, a, number)
			if sweeper.covers(number) {
				t.Error("the walk still has the retired number")
			}

			// The chat's place goes, the owner puts the number back in use, and the folder opens.
			delete(j.stuck, number)
			if err := errors.Join(os.Remove(layout.SlotDir("A")), os.Remove(layout.retired(number)), os.Chmod(closed, 0o755)); err != nil {
				t.Fatal(err)
			}
			if got := newChat(t, a, "B"); got != number {
				t.Fatalf("the next chat got number %d, want %d once it was back in use", got, number)
			}
			mine := filepath.Join(root, "new-chat-file")
			writeLeft(t, mine, 0o644)
			other := newChat(t, a, "C")
			if err := a.Remove(t.Context(), "C"); err != nil {
				t.Fatalf("chat %d was not removed: %v", other, err)
			}
			if absent(mine) {
				t.Error("the walk for another release deleted a file of the chat that has the number now")
			}
		})
	}
}

// A new chat gets no number that the walk under way is for, though nothing asks for it any more.
func TestANewChatGetsNoNumberTheWalkUnderWayIsFor(t *testing.T) {
	withJanitor(t)
	_, a := chatsLayout(t)
	sweeper := useSweep(t, 0, t.TempDir())
	sweeper.pass = &sweepPass{numbers: []int{0}, done: make(chan struct{})}
	if got := newChat(t, a, "A"); got == 0 {
		t.Error("a new chat got the number the walk under way is for")
	}
	close(sweeper.pass.done)
	if got := newChat(t, a, "B"); got != 0 {
		t.Errorf("the next chat got number %d, want 0 once the walk ended", got)
	}
}

// A folder of the user that moved, or whose name another has now, by the time the walk takes it away
// keeps the round from proving anything.
func TestAFolderThatMovedBeforeItIsTakenAwayIsMissedThisRound(t *testing.T) {
	for name, swap := range map[string]bool{"moved": false, "swapped": true} {
		t.Run(name, func(t *testing.T) {
			was := openEntryAt
			t.Cleanup(func() { openEntryAt = was })
			root := t.TempDir()
			folder := filepath.Join(root, "made")
			others := filepath.Join(folder, "others") // stands in for files the walk must leave: it is left out
			if err := os.MkdirAll(others, 0o755); err != nil {
				t.Fatal(err)
			}
			openEntryAt = func(dir int, entry string, flags int, mode uint32) (int, error) {
				if entry == "made" && flags&unix.O_DIRECTORY != 0 {
					if err := os.Rename(folder, filepath.Join(root, "moved")); err != nil {
						t.Error(err)
					}
					if swap {
						if err := os.Mkdir(folder, 0o755); err != nil {
							t.Error(err)
						}
					}
				}
				return was(dir, entry, flags, mode)
			}
			walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
			walk.skip = func(path string, _ *unix.Stat_t) bool { return path == others }
			if err := walk.root(t.Context(), root); err != nil {
				t.Fatal(err)
			}
			if walk.missed == 0 {
				t.Error("a folder that moved before it was taken away does not keep the round from proving anything")
			}
		})
	}
}

// The walk's bounds are read when the service starts: with none set, each is its default.
func TestTheWalksBoundsAreTheirDefaultsWhenTheServiceStarts(t *testing.T) {
	for _, name := range []string{sweepTryTimeoutEnv, sweepPassTimeoutEnv, inventoryTimeoutEnv} {
		if os.Getenv(name) != "" {
			t.Skipf("%s is set here", name)
		}
	}
	if sweepTryTimeout != time.Minute || sweepPassTimeout != 3*time.Hour || inventoryTimeout != 2*time.Hour {
		t.Errorf("the walk starts with a try of %v, a pass of %v and a list of %v, want 1m, 3h and 2h", sweepTryTimeout, sweepPassTimeout, inventoryTimeout)
	}
}

// A pass leaves out guarded folders by what protectedIn says of the chat folders, those of the chats'
// Libraries included, not by what macOS keeps from everybody alone.
func TestAPassLeavesOutTheGuardedFoldersOfTheChatsLibraries(t *testing.T) {
	layout, a := chatsLayout(t)
	sweeper := useSweep(t, 3, t.TempDir())
	was := sweepProtection
	t.Cleanup(func() { sweepProtection = was })
	var asked []string
	sweepProtection = func(chats string) func(string, *unix.Stat_t, error) bool {
		asked = append(asked, chats)
		return was(chats)
	}
	if err := sweeper.try(t.Context(), a, 3); err != nil {
		t.Fatalf("the number waits: %v", err)
	}
	if len(asked) == 0 || slices.ContainsFunc(asked, func(chats string) bool { return chats != layout.Chats() }) {
		t.Errorf("the pass's rounds asked for the folders to leave out under %q, want the chat folders %q", asked, layout.Chats())
	}
}

// A file whose name macOS keeps from going (EPERM, also after its locks are cleared), with no other
// name, in a folder macOS keeps from everybody else, is left as vacate leaves it, not stuck.
func TestAFileMacOSKeepsFromGoingIsLeftWhereNobodyElseGetsAtIt(t *testing.T) {
	was, wasRoot, wasGroup := unlinkEntryAt, rootUID, rootGID
	t.Cleanup(func() { unlinkEntryAt, rootUID, rootGID = was, wasRoot, wasGroup })
	rootUID, rootGID = os.Getuid(), os.Getgid() // the folder that keeps the file is taken away
	unlinkEntryAt = func(dir int, name string, flags int) error {
		if name == "kept" {
			return unix.EPERM
		}
		return was(dir, name, flags)
	}
	root := t.TempDir()
	guarded := filepath.Join(root, "guarded")
	kept := filepath.Join(guarded, "kept")
	writeLeft(t, kept, 0o644)
	t.Cleanup(func() { _ = os.Chmod(guarded, 0o755) })
	walk := newSweepWalk(sweepUsers{uint32(os.Getuid()): true})
	walk.protected = func(path string, _ *unix.Stat_t, err error) bool {
		return path == guarded && errors.Is(err, unix.EPERM)
	}
	if err := walk.root(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(walk.skipped, kept) {
		t.Errorf("a guarded file in a guarded folder is not left out: skipped %v", walk.skipped)
	}
	if tally := walk.tally[uint32(os.Getuid())]; tally != nil && tally.stuckN != 0 {
		t.Errorf("the guarded file is stuck: %+v", tally)
	}
}

// A new chat gets no number whose release still waits for the walk, though no walk is under way.
func TestANewChatGetsNoNumberAReleaseStillWaitsForTheWalkFor(t *testing.T) {
	withJanitor(t)
	_, a := chatsLayout(t)
	sweeper := useSweep(t, 0, t.TempDir())
	sweeper.wanting[0] = time.Now()
	if got := newChat(t, a, "A"); got == 0 {
		t.Error("a new chat got a number whose release still waits for the walk")
	}
}

// The walk of the shared folders before a new chat starts again at each try. One that runs out of time
// says which folders hold too many files and what to do, since every new chat is refused until then.
func TestAWalkOfTheSharedFoldersThatRunsOutOfTimeSaysWhatToDo(t *testing.T) {
	shared := t.TempDir()
	was := sharedFolders
	t.Cleanup(func() { sharedFolders = was })
	sharedFolders = []string{shared}
	ctx, cancel := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
	defer cancel()
	err := sweepShared(ctx, os.Getuid())
	if err == nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a walk out of time gave %v", err)
	}
	for _, want := range []string{"it was in " + shared, "may hold many files", "files of your own", "leave the system's files alone", "start the workspace again"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("%q does not say %q", err, want)
		}
	}
	// Control: in time, the same walk finds nothing.
	if err := sweepShared(t.Context(), os.Getuid()); err != nil {
		t.Errorf("a walk in time gave %v", err)
	}
}

// A walk that proves nothing of a number replaces what an older walk said of it: the try after the
// wait walks again, rather than answering with files the older walk could not remove.
func TestAWaitOfALaterWalkReplacesAnOlderWalksStuckFiles(t *testing.T) {
	s := newFileSweeper()
	user := sweepUserOf(4)
	layout := Layout{Root: t.TempDir()} // each settled walk writes its record there
	stuck := &sweepPass{numbers: []int{4}, layout: layout, tally: map[uint32]*sweepTally{user: {stuckN: 1, stuck: []string{"/private/tmp/x"}}}}
	s.settlePass(stuck)
	blind := &sweepPass{numbers: []int{4}, layout: layout, blind: []string{"/Users/Shared/closed"}, foundBy: map[uint32]int{user: 1}}
	s.settlePass(blind)
	err, ok := s.result(4)
	if !ok || err == nil || isFound(err) {
		t.Fatalf("after the later walk the try says %v (%v), want its wait", err, ok)
	}
	if err, ok := s.result(4); ok {
		t.Errorf("the try after the wait answers %v instead of walking again", err)
	}
	// Control: without the later walk, the older walk's files are the answer.
	s = newFileSweeper()
	s.settlePass(stuck)
	if err, ok := s.result(4); !ok || !isFound(err) {
		t.Errorf("the older walk's files are not the answer: %v (%v)", err, ok)
	}
}
