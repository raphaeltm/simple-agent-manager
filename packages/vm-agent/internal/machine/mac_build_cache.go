package machine

// What Xcode compiled in one chat of a Mac, for the next chats on the same project. Each chat builds
// with a cache of its own. When it sleeps, root takes that, so that no chat can change it, and a new chat
// starts with a copy. On Apple's file system a copy takes hardly any time or space. All of this only
// saves time, so it must never keep a chat from starting, sleeping or being deleted.

import (
	"context"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// buildCacheTimeout is for the copy that a chat waits for when it starts. Without one it compiles
	// everything itself, which takes about as long.
	buildCacheTimeout = 30 * time.Second
	// sortCachesTimeout is for looking through what chats left, which nobody waits for.
	sortCachesTimeout = 5 * time.Minute
	// buildCacheAge counts from when a cache was new, not from when it last grew. So one that is damaged,
	// or that a chat put wrong results in, ends too.
	buildCacheAge = 7 * 24 * time.Hour
	// firstCachingXcode is the oldest version whose cache was seen to work across folders.
	firstCachingXcode = 27
)

// xcodeSettings is a file that xcodebuild adds to the settings of every project (XCODE_XCCONFIG_FILE).
//
// Xcode finds a result again only if the paths in the command are the same, and every chat has its own
// folder. So the compilers are told to write the chat's folder and Xcode's build folder as fixed names.
// Xcode undoes that for warnings and debugging, but not for a test that looks for files next to its own
// source with #filePath, and a report of code coverage would leave those files out. Those are compiled
// with the real paths. Xcode measures coverage in every build of a Swift package, and of an app whose test
// plan asks for it, unless the build says CLANG_COVERAGE_MAPPING=NO (MAC_INSTRUCTION tells agents). So is
// everything if the build folder is so near the top that the whole disk would get a fixed name.
func xcodeSettings(dir string) string {
	return `// Written by SAM: lets chats on the same project reuse what Xcode compiled.
COMPILATION_CACHE_ENABLE_CACHING = YES
COMPILATION_CACHE_CAS_PATH = ` + filepath.Join(dir, "cache", "xcode") + `
SWIFT_ENABLE_PREFIX_MAPPING = YES
CLANG_ENABLE_PREFIX_MAPPING = YES
SAM_TARGET_com_apple_product_type_bundle_unit_test = _OFF
SAM_TARGET_com_apple_product_type_bundle_ui_testing = _OFF
SAM_COVERAGE_YES = _OFF
SAM_TARGET = $(SAM_TARGET_$(PRODUCT_TYPE:identifier))
SAM_COVERAGE = $(SAM_COVERAGE_$(CLANG_COVERAGE_MAPPING))
SAM_BUILDS = $(BUILD_DIR)/../..
SAM_ROOT__ = _OFF
SAM_ROOT = $(SAM_ROOT_$(SAM_BUILDS:standardizepath:identifier))
SAM_PATHS = $(SAM_BUILDS:standardizepath)=/^builds ` + dir + `=/^chat
SWIFT_OTHER_PREFIX_MAPPINGS = $(SAM_PATHS$(SAM_TARGET)$(SAM_COVERAGE)$(SAM_ROOT))
CLANG_OTHER_PREFIX_MAPPINGS = $(SAM_PATHS$(SAM_TARGET)$(SAM_COVERAGE)$(SAM_ROOT))
`
}

func xcodeSettingsFile(dir string) string { return filepath.Join(dir, "cache", "sam.xcconfig") }

// buildCacheLimits are several times what a large app fills. A cache only grows, so one that gets here
// is dropped, and the next chat starts a new one.
type buildCacheLimits struct {
	Bytes int64
	Files int
}

var maxBuildCache = buildCacheLimits{Bytes: 10 << 30, Files: 100_000}

// buildCaches are what root keeps, one for each project and version of Xcode.
type buildCaches struct{ layout Layout }

var (
	// buildCachesInUse is held to copy one, and to put another in its place or take it away. All of
	// that is quick, because it only renames.
	buildCachesInUse sync.RWMutex
	sortingCaches    sync.Mutex
)

func (c buildCaches) root() string { return filepath.Join(c.layout.Root, "caches", "xcode") }

// left is where a chat's cache goes, out of the chat's reach, until sort has looked through it.
func (c buildCaches) left() string { return filepath.Join(c.layout.Root, "caches", "left") }

// of is the place for a chat's project. The record is SAM's own: a chat cannot name another project.
func (c buildCaches) of(slot *Slot, xcode string) (string, error) {
	return filepath.Join(c.root(), slot.ProjectID+"@"+xcode), validWorkspaceID(slot.ProjectID)
}

// note says when the cache was new that a chat started with a copy of. The kept one may be gone, and with
// it that time, before the chat leaves its copy.
func (c buildCaches) note(workspaceID string) string {
	return filepath.Join(c.layout.Root, "caches", "born", workspaceID)
}

func (c buildCaches) remember(workspaceID string, born time.Time) error {
	note := c.note(workspaceID)
	return errors.Join(os.MkdirAll(filepath.Dir(note), 0o700), os.WriteFile(note, []byte(strconv.FormatInt(born.Unix(), 10)), 0o600))
}

// bornAt reads the time that a note, or the name of a place in left, starts with.
func bornAt(text string) time.Time {
	seconds, _, _ := strings.Cut(text, "-")
	if born, err := strconv.ParseInt(seconds, 10, 64); err == nil {
		return time.Unix(born, 0)
	}
	return time.Now()
}

func (c buildCaches) slot(workspaceID string) (*Slot, error) {
	var slot Slot
	return &slot, readJSON(c.layout.SlotFile(workspaceID), &slot)
}

// leave takes what a chat compiled out of its folder. The chat's processes are gone. Only a chat that
// sleeps leaves something: whoever deletes a chat may do so because of what it did.
func (c buildCaches) leave(workspaceID, folder, xcode string) error {
	note, _ := os.ReadFile(c.note(workspaceID)) // none if the chat started with an empty cache
	defer os.Remove(c.note(workspaceID))
	for _, path := range []string{folder, filepath.Join(folder, "xcode")} {
		if info, err := os.Lstat(path); err != nil || !info.IsDir() {
			return unlessAbsent(err)
		}
	}
	slot, err := c.slot(workspaceID)
	if err != nil || !slot.KeepFiles {
		return err
	}
	kept, err := c.of(slot, xcode)
	if err != nil {
		return err
	}
	for _, path := range []string{filepath.Dir(c.left()), c.left(), c.root()} {
		if err := errors.Join(os.MkdirAll(path, 0o700), os.Chmod(path, 0o700)); err != nil {
			return err
		}
	}
	place, err := os.MkdirTemp(c.left(), strconv.FormatInt(bornAt(string(note)).Unix(), 10)+"-*")
	if err != nil {
		return err
	}
	return os.Rename(filepath.Join(folder, "xcode"), filepath.Join(place, filepath.Base(kept)))
}

// sort keeps what chats left, if it is more than what is there from others. It also goes on with what
// an earlier one did not finish.
func (c buildCaches) sort(ctx context.Context, most buildCacheLimits) {
	sortingCaches.Lock()
	defer sortingCaches.Unlock()
	ctx, cancel := context.WithTimeout(ctx, sortCachesTimeout)
	defer cancel()
	places, _ := os.ReadDir(c.left())
	for _, place := range places {
		folder := filepath.Join(c.left(), place.Name())
		entries, _ := os.ReadDir(folder)
		if info, err := place.Info(); err == nil && len(entries) == 0 && time.Since(info.ModTime()) < time.Minute {
			continue // leave made it a moment ago, and is about to move something there
		}
		for _, entry := range entries {
			if entry.Name() == replaced {
				continue
			}
			if err := c.keep(ctx, folder, entry.Name(), most); err != nil {
				slog.Warn("machine: what a chat compiled is not kept for others", "project", entry.Name(), "error", err)
			}
		}
		if err := removeLocked(ctx, folder); err != nil {
			slog.Error("machine: compiled results not deleted", "folder", place.Name(), "error", err)
		}
	}
}

// replaced is what an old cache is called until it is deleted.
const replaced = "replaced"

func (c buildCaches) keep(ctx context.Context, folder, name string, most buildCacheLimits) error {
	fresh, kept := filepath.Join(folder, name), filepath.Join(c.root(), name)
	born := time.Now()
	if place := filepath.Base(folder); strings.Contains(place, "-") {
		born = bornAt(place)
	}
	if time.Since(born) >= buildCacheAge {
		return nil
	}
	size, err := takeOver(ctx, fresh, os.Getuid(), most)
	if errors.Is(err, errTooMuch) {
		return errors.Join(err, c.replace(kept, "", folder))
	}
	if err != nil {
		return err
	}
	if runtime.GOOS == "darwin" { // rights that the chat gave to others
		if err := command(ctx, "/bin/chmod", "-RN", fresh); err != nil {
			return err
		}
	}
	before, err := takeOver(ctx, kept, os.Getuid(), most)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if size <= before {
		return nil
	}
	if info, err := os.Stat(kept); err == nil && info.ModTime().Before(born) {
		born = info.ModTime()
	}
	return errors.Join(os.Chtimes(fresh, born, born), c.replace(kept, fresh, folder))
}

// replace puts fresh, or nothing, in the place of a kept cache, which goes to a folder that is deleted.
func (c buildCaches) replace(kept, fresh, folder string) error {
	buildCachesInUse.Lock()
	defer buildCachesInUse.Unlock()
	err := unlessAbsent(os.Rename(kept, filepath.Join(folder, replaced)))
	if err != nil || fresh == "" {
		return err
	}
	return os.Rename(fresh, kept)
}

// tidy deletes old caches, and everything if the disk is nearly full.
func (c buildCaches) tidy(ctx context.Context, crowded func() bool) {
	entries, _ := os.ReadDir(c.root()) // none on Linux
	all := len(entries) > 0 && crowded()
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil || (!all && time.Since(info.ModTime()) < buildCacheAge) {
			continue
		}
		place, err := os.MkdirTemp(c.left(), "")
		if err == nil {
			err = c.replace(filepath.Join(c.root(), entry.Name()), "", place)
		}
		if err != nil {
			slog.Error("machine: compiled results not deleted", "project", entry.Name(), "error", err)
		}
	}
	c.sort(ctx, maxBuildCache)
}

// giveBuilds prepares the cache of a chat that starts. Nothing of the chat runs yet, so what is there
// cannot change meanwhile. A chat that only starts again goes on with what it has.
func (a accountLauncher) giveBuilds(ctx context.Context, workspaceID, dir string, number int) error {
	folder := filepath.Dir(xcodeSettingsFile(dir))
	if exists(folder) {
		return nil
	}
	// Under another name until it is complete: xcodebuild stops if the settings are missing.
	fresh := folder + ".new"
	if err := errors.Join(removeLocked(ctx, fresh), os.Mkdir(fresh, 0o700)); err != nil {
		return err
	}
	settings := "// SAM has nothing to add for this version of Xcode.\n"
	if xcode := newHostTools().xcode(ctx); reusesBuilds(xcode) {
		settings = xcodeSettings(dir)
		if err := (buildCaches{a.layout}).copyTo(ctx, workspaceID, xcode, filepath.Join(fresh, "xcode")); err != nil {
			slog.Warn("machine: this workspace compiles everything itself", "workspaceId", workspaceID, "error", err)
		}
	}
	if err := os.WriteFile(filepath.Join(fresh, filepath.Base(xcodeSettingsFile(dir))), []byte(settings), 0o600); err != nil {
		return err
	}
	owner := strconv.Itoa(firstUserID + number)
	if err := give(ctx, owner+":"+owner, fresh); err != nil {
		return err
	}
	return os.Rename(fresh, folder)
}

func (c buildCaches) copyTo(ctx context.Context, workspaceID, xcode, to string) error {
	slot, err := c.slot(workspaceID)
	if err != nil {
		return err
	}
	kept, err := c.of(slot, xcode)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, buildCacheTimeout)
	defer cancel()
	// RLock would not end with the context, and one who wants to replace a cache may wait for a slow copy.
	for !buildCachesInUse.TryRLock() {
		if pause(ctx, 20*time.Millisecond); ctx.Err() != nil {
			return ctx.Err()
		}
	}
	defer buildCachesInUse.RUnlock()
	info, err := os.Stat(kept)
	if err != nil {
		return unlessAbsent(err)
	}
	if err := errors.Join(c.remember(workspaceID, info.ModTime()), command(ctx, "/bin/cp", "-cR", kept, to)); err != nil {
		return errors.Join(err, os.RemoveAll(to), unlessAbsent(os.Remove(c.note(workspaceID))))
	}
	return nil
}

// leaveBuilds is quick: SAM waits for a chat to be asleep. What it leaves is looked through afterwards,
// or by the next tidy if the service ends before.
func (a accountLauncher) leaveBuilds(ctx context.Context, workspaceID string, number int) {
	caches := buildCaches{a.layout}
	folder := filepath.Dir(xcodeSettingsFile(filepath.Join(a.layout.Chats(), strconv.Itoa(number))))
	xcode := newHostTools().xcode(ctx)
	if !reusesBuilds(xcode) {
		return
	}
	if err := caches.leave(workspaceID, folder, xcode); err != nil {
		slog.Warn("machine: what this workspace compiled is not kept for others", "workspaceId", workspaceID, "error", err)
	}
	go caches.sort(context.WithoutCancel(ctx), maxBuildCache)
}

var errTooMuch = errors.New("there is too much in it")

// takeOver makes everything in a folder the owner's alone and returns how much disk it uses. Xcode
// keeps folders and plain files. Whatever else is there, such as a link to somewhere, goes. A Root does
// not follow a link out of the folder, should anything of the chat still run.
func takeOver(ctx context.Context, folder string, owner int, most buildCacheLimits) (int64, error) {
	root, err := os.OpenRoot(folder)
	if err != nil {
		return 0, err
	}
	defer root.Close()
	size, files := int64(0), 0
	err = fs.WalkDir(root.FS(), ".", func(path string, entry fs.DirEntry, err error) error {
		if err = errors.Join(err, ctx.Err()); err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok {
			return errors.New("the owner is not known")
		}
		size, files = size+stat.Blocks*512, files+1
		if size > most.Bytes || files > most.Files {
			return errTooMuch
		}
		mode := os.FileMode(0o700)
		if !info.IsDir() {
			if !info.Mode().IsRegular() || stat.Nlink != 1 {
				return root.Remove(path)
			}
			mode = 0o600
		}
		return errors.Join(root.Lchown(path, owner, owner), root.Chmod(path, mode))
	})
	return size, err
}

// reusesBuilds says whether this version of Xcode can. Without Xcode there is none.
func reusesBuilds(version string) bool {
	major, _, _ := strings.Cut(version, ".")
	number, err := strconv.Atoi(major)
	return err == nil && number >= firstCachingXcode
}
