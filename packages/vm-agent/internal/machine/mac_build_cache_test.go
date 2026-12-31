package machine

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestEveryMacChatCompilesWithACacheOfItsOwn(t *testing.T) {
	r := newMacRig(t)
	accounts := accountLauncher{r.layout}
	seen := map[string]bool{}
	for _, id := range []string{"WS1", "WS2"} {
		r.create(t, id)
		r.runs(t, id)
		at, err := accounts.Prepare(t.Context(), r.layout.SlotDir(id))
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Contains(at.Env, "XCODE_XCCONFIG_FILE="+at.Dir+"/cache/sam.xcconfig") {
			t.Errorf("%s is told %q", id, at.Env)
		}
		settings := xcodeSettings(at.Dir)
		if !strings.Contains(settings, "COMPILATION_CACHE_CAS_PATH = "+at.Dir+"/cache/xcode\n") || !strings.Contains(settings, " "+at.Dir+"=/^chat\n") {
			t.Errorf("the settings of %s:\n%s", id, settings)
		}
		seen[settings] = true
	}
	if len(seen) != 2 {
		t.Error("two chats have the same settings")
	}
}

func TestOnlyAnXcodeThatCanReuseBuildsIsAskedTo(t *testing.T) {
	for version, want := range map[string]bool{"": false, "16.4": false, "26.2": false, "27.0": true, "27": true, "28.1.1": true} {
		if got := reusesBuilds(version); got != want {
			t.Errorf("Xcode %q: %v", version, got)
		}
	}
}

func TestASleepingChatLeavesItsCacheToRoot(t *testing.T) {
	r := newMacRig(t)
	r.create(t, "WS1")
	r.runs(t, "WS1")
	r.put(t, "WS1", "cache/xcode/v1.data", "home/kept")
	r.sleep(t, "WS1")
	if r.has("WS1", "cache") || !r.has("WS1", "home/kept") {
		t.Errorf("cache kept: %v, home kept: %v", r.has("WS1", "cache"), r.has("WS1", "home/kept"))
	}
}

// The chat writes in its cache, so what root takes over may hold anything the chat can make.
func TestRootTakesOverNothingButFoldersAndPlainFiles(t *testing.T) {
	folder, outside := t.TempDir(), filepath.Join(t.TempDir(), "secret")
	in := func(name string) string { return filepath.Join(folder, name) }
	if err := errors.Join(os.WriteFile(outside, []byte("root's"), 0o644), os.Mkdir(in("v1"), 0o777),
		os.WriteFile(in("v1/data"), make([]byte, 8192), 0o777), os.Chmod(in("v1/data"), 0o777|os.ModeSetuid),
		os.Symlink(outside, in("link")), os.Symlink(filepath.Dir(outside), in("v1/folder")), os.Link(outside, in("same")),
		syscall.Mkfifo(in("pipe"), 0o666)); err != nil {
		t.Fatal(err)
	}
	size, err := takeOver(t.Context(), folder, os.Getuid(), maxBuildCache)
	if err != nil || size < 8192 || size > 1<<20 {
		t.Errorf("%d bytes, %v", size, err)
	}
	var left []string
	for _, path := range []string{"link", "v1/folder", "same", "pipe", "v1/data"} {
		if exists(in(path)) {
			left = append(left, path)
		}
	}
	if !slices.Equal(left, []string{"v1/data"}) {
		t.Errorf("left: %q", left)
	}
	if info, err := os.Lstat(in("v1/data")); err != nil || info.Mode() != 0o600 {
		t.Errorf("%v %v", info.Mode(), err)
	}
	if info, err := os.Stat(outside); err != nil || info.Mode().Perm() != 0o644 {
		t.Errorf("a file outside changed: %v %v", info, err)
	}
}

// compiled is what Xcode would leave in a chat's folder: files of some thousand bytes each.
func (r *rig) compiled(t *testing.T, workspace string, files int) {
	t.Helper()
	for i := range files {
		r.put(t, workspace, "cache/xcode/v1/"+string(rune('a'+i)))
		if err := os.WriteFile(filepath.Join(r.layout.SlotDir(workspace), "cache/xcode/v1", string(rune('a'+i))), make([]byte, 8192), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func (r *rig) leaves(t *testing.T, workspace, xcode string, sleeps bool) {
	t.Helper()
	if err := errors.Join(r.slots.change(workspace, func(s *Slot) { s.KeepFiles, s.ProjectID = sleeps, "P" }),
		buildCaches{r.layout}.leave(workspace, filepath.Join(r.layout.SlotDir(workspace), "cache"), xcode)); err != nil {
		t.Fatal(err)
	}
}

func TestTheNextChatGetsTheFullestCacheOfItsProjectAndXcode(t *testing.T) {
	r := newMacRig(t)
	caches := buildCaches{r.layout}
	files := func(name string) int {
		entries, _ := os.ReadDir(filepath.Join(caches.root(), name, "v1"))
		return len(entries)
	}
	for i, step := range []struct {
		files  int
		xcode  string
		sleeps bool
		most   buildCacheLimits
		want   int // files kept for Xcode 27.0
	}{
		{2, "27.0", true, maxBuildCache, 2},
		{1, "27.0", true, maxBuildCache, 2},  // less than what is there
		{3, "27.0", false, maxBuildCache, 2}, // a deleted chat leaves nothing
		{3, "27.0", true, maxBuildCache, 3},
		{4, "27.1", true, maxBuildCache, 3},
		{4, "27.0", true, buildCacheLimits{Bytes: 20 << 10, Files: 100}, 0}, // full: the next starts anew
		{1, "27.0", true, maxBuildCache, 1},
		{4, "27.0", true, buildCacheLimits{Bytes: 1 << 30, Files: 5}, 0},
	} {
		id := "WS" + string(rune('A'+i))
		r.create(t, id)
		r.runs(t, id)
		r.compiled(t, id, step.files)
		r.leaves(t, id, step.xcode, step.sleeps)
		if gone := !r.has(id, "cache/xcode"); gone != step.sleeps {
			t.Errorf("step %d: taken from the chat: %v", i, gone)
		}
		caches.sort(t.Context(), step.most)
		if got := files("P@27.0"); got != step.want {
			t.Errorf("step %d: %d files are kept, want %d", i, got, step.want)
		}
		if left, _ := os.ReadDir(caches.left()); len(left) > 0 {
			t.Errorf("step %d: %d folders are left over", i, len(left))
		}
	}
	// Growing does not make a cache younger.
	old := time.Now().Add(-3 * 24 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(filepath.Join(caches.root(), "P@27.1"), old, old); err != nil {
		t.Fatal(err)
	}
	r.create(t, "LAST")
	r.runs(t, "LAST")
	r.compiled(t, "LAST", 5)
	r.leaves(t, "LAST", "27.1", true)
	caches.sort(t.Context(), maxBuildCache)
	if info, err := os.Stat(filepath.Join(caches.root(), "P@27.1")); err != nil || !info.ModTime().Equal(old) {
		t.Errorf("a cache from %s that grew is from %v now (%v)", old, info, err)
	}
	if got := files("P@27.1"); got != 5 {
		t.Errorf("the other Xcode has %d files", got)
	}
}

// A chat may leave its copy when the cache that it came from is long gone.
func TestACopyIsAsOldAsWhatItCameFrom(t *testing.T) {
	r := newMacRig(t)
	caches := buildCaches{r.layout}
	kept := filepath.Join(caches.root(), "P@27.0")
	now := time.Now().Truncate(time.Second)
	leaves := func(id string, files int, born time.Time) {
		t.Helper()
		r.create(t, id)
		r.runs(t, id)
		r.compiled(t, id, files)
		if err := caches.remember(id, born); err != nil {
			t.Fatal(err)
		}
		r.leaves(t, id, "27.0", true)
		caches.sort(t.Context(), maxBuildCache)
		if exists(caches.note(id)) {
			t.Errorf("the note of %s is left", id)
		}
	}
	leaves("WSOLD", 1, now.Add(-buildCacheAge))
	if exists(kept) {
		t.Fatal("a copy that is too old is kept")
	}
	for i, days := range []time.Duration{3, 1, 5} { // the oldest counts, whichever comes first
		leaves("WS"+string(rune('A'+i)), i+1, now.Add(-days*24*time.Hour))
		want := now.Add(-max(3, days) * 24 * time.Hour)
		if info, err := os.Stat(kept); err != nil || !info.ModTime().Equal(want) {
			t.Errorf("after a copy of %d days: %v (%v), want %v", days, info, err, want)
		}
	}
}

func TestAChatDoesNotWaitLongForACache(t *testing.T) {
	r := newMacRig(t)
	r.create(t, "WS1")
	r.runs(t, "WS1")
	buildCachesInUse.Lock()
	defer buildCachesInUse.Unlock()
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	ended := make(chan error, 1)
	go func() {
		ended <- (buildCaches{r.layout}).copyTo(ctx, "WS1", "27.0", filepath.Join(t.TempDir(), "xcode"))
	}()
	select {
	case err := <-ended:
		if err == nil {
			t.Error("the copy was made while the cache was being replaced")
		}
	case <-time.After(10 * time.Second):
		t.Error("the chat still waits")
	}
}

// Whatever is in the place of the cache, the chat sleeps, and nothing outside its folder is touched.
func TestAnOddCacheIsNotKept(t *testing.T) {
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "file"), []byte("not the chat's"), 0o644); err != nil {
		t.Fatal(err)
	}
	for name, prepare := range map[string]func(dir string) error{
		"none": func(string) error { return nil },
		"a file": func(dir string) error {
			return errors.Join(os.Mkdir(dir+"/cache", 0o700), os.WriteFile(dir+"/cache/xcode", make([]byte, 9000), 0o600))
		},
		"a link": func(dir string) error {
			return errors.Join(os.Mkdir(dir+"/cache", 0o700), os.Symlink(outside, dir+"/cache/xcode"))
		},
		"a link before it": func(dir string) error {
			return errors.Join(os.Mkdir(outside+"/xcode", 0o700), os.Symlink(outside, dir+"/cache"))
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newMacRig(t)
			r.create(t, "WS1")
			r.runs(t, "WS1")
			if err := prepare(r.layout.SlotDir("WS1")); err != nil {
				t.Fatal(err)
			}
			r.leaves(t, "WS1", "27.0", true)
			caches := buildCaches{r.layout}
			caches.sort(t.Context(), maxBuildCache)
			if entries, _ := os.ReadDir(caches.root()); len(entries) > 0 || !exists(filepath.Join(outside, "file")) {
				t.Errorf("kept: %v", entries)
			}
		})
	}
}

// Without its own settings xcodebuild stops, and the next start would not make them again.
func TestSettingsThatTheChatCannotReadAreNotPutInPlace(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root can give files away")
	}
	r := newMacRig(t)
	r.create(t, "WS1")
	r.runs(t, "WS1")
	at, err := accountLauncher{r.layout}.Prepare(t.Context(), r.layout.SlotDir("WS1"))
	if err != nil {
		t.Fatal(err)
	}
	if err := (accountLauncher{r.layout}).giveBuilds(t.Context(), "WS1", at.Dir, 0); err == nil || exists(filepath.Join(at.Dir, "cache")) {
		t.Errorf("%v, in place: %v", err, exists(filepath.Join(at.Dir, "cache")))
	}
}

func TestTheProjectOfACacheIsNotTheChatsToChoose(t *testing.T) {
	r := newMacRig(t)
	r.create(t, "WS1")
	r.runs(t, "WS1")
	caches := buildCaches{r.layout}
	r.put(t, "WS1", "cache/projectId", "home/projectId")
	of := func() (string, error) {
		slot, err := caches.slot("WS1")
		if err != nil {
			t.Fatal(err)
		}
		return caches.of(slot, "27.0")
	}
	if got, err := of(); err != nil || got != filepath.Join(caches.root(), "proj-WS1@27.0") {
		t.Errorf("%q %v", got, err)
	}
	if err := r.slots.change("WS1", func(s *Slot) { s.ProjectID = "../../state" }); err != nil {
		t.Fatal(err)
	}
	if got, err := of(); err == nil {
		t.Errorf("a project outside the caches: %q", got)
	}
}

func TestCachesGoWhenTheyAreOldOrTheDiskIsFull(t *testing.T) {
	for name, test := range map[string]struct {
		used float64
		left []string
	}{
		"room":    {50, []string{"NEW"}},
		"no room": {95, nil},
	} {
		t.Run(name, func(t *testing.T) {
			r := newMacRig(t)
			caches := buildCaches{r.layout}
			for project, age := range map[string]time.Duration{"NEW": time.Hour, "OLD": 8 * 24 * time.Hour} {
				folder := filepath.Join(caches.root(), project)
				when := time.Now().Add(-age)
				if err := errors.Join(os.MkdirAll(filepath.Join(folder, "v1"), 0o700), os.MkdirAll(caches.left(), 0o700), os.Chtimes(folder, when, when)); err != nil {
					t.Fatal(err)
				}
			}
			r.slots.diskPercent = func() (float64, error) { return test.used, nil }
			r.slots.tidy(t.Context(), keptRules{Days: 30, DiskPercent: 90})
			var left []string
			entries, _ := os.ReadDir(caches.root())
			for _, entry := range entries {
				left = append(left, entry.Name())
			}
			if entries, _ := os.ReadDir(caches.left()); len(entries) > 0 {
				t.Errorf("not deleted: %v", entries)
			}
			if !slices.Equal(left, test.left) {
				t.Errorf("left %q, want %q", left, test.left)
			}
		})
	}
}

// Another chat may be moving its cache there right now.
func TestAPlaceThatWasJustMadeIsNotDeleted(t *testing.T) {
	caches := buildCaches{Layout{Root: t.TempDir()}}
	fresh, old := filepath.Join(caches.left(), "fresh"), filepath.Join(caches.left(), "old")
	if err := errors.Join(os.MkdirAll(fresh, 0o700), os.MkdirAll(old, 0o700), os.Chtimes(old, time.Time{}, time.Now().Add(-time.Hour))); err != nil {
		t.Fatal(err)
	}
	caches.sort(t.Context(), maxBuildCache)
	if !exists(fresh) || exists(old) {
		t.Errorf("the new place is there: %v, the old one: %v", exists(fresh), exists(old))
	}
}
