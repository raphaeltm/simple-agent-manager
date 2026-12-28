package machine

import (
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
		at, err := accounts.Prepare(r.layout.SlotDir(id))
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
	size, err := takeOver(folder, os.Getuid())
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

func TestTheProjectOfACacheIsNotTheChatsToChoose(t *testing.T) {
	r := newMacRig(t)
	r.create(t, "WS1")
	r.runs(t, "WS1")
	caches := buildCaches{r.layout}
	r.put(t, "WS1", "cache/projectId", "home/projectId")
	if got, err := caches.of("WS1"); err != nil || got != filepath.Join(caches.root(), "proj-WS1") {
		t.Errorf("%q %v", got, err)
	}
	if err := r.slots.change("WS1", func(s *Slot) { s.ProjectID = "../../state" }); err != nil {
		t.Fatal(err)
	}
	if got, err := caches.of("WS1"); err == nil {
		t.Errorf("a project outside the caches: %q", got)
	}
}

func TestCachesGoWhenNobodyUsesThemOrTheDiskIsFull(t *testing.T) {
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
				if err := errors.Join(os.MkdirAll(filepath.Join(folder, "v1"), 0o700), os.Chtimes(folder, when, when)); err != nil {
					t.Fatal(err)
				}
			}
			r.slots.diskPercent = func() (float64, error) { return test.used, nil }
			r.slots.tidy(t.Context(), keptRules{Days: 7, DiskPercent: 90})
			var left []string
			entries, _ := os.ReadDir(caches.root())
			for _, entry := range entries {
				left = append(left, entry.Name())
			}
			if !slices.Equal(left, test.left) {
				t.Errorf("left %q, want %q", left, test.left)
			}
		})
	}
}
