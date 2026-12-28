package machine

// What Xcode compiled in one chat of a Mac, for the next chats on the same project. Each chat builds
// with a cache of its own. When it sleeps or ends, root keeps a copy that no chat can change, and a new
// chat starts with a copy of that. On Apple's file system both take no time and no space.

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// buildCacheLimit is several times what a large app fills. A cache only grows, so one that gets
	// here is dropped, and the next chat starts a new one.
	buildCacheLimit   = 10 << 30
	buildCacheTimeout = 2 * time.Minute
	// firstCachingXcode is the oldest version whose cache was seen to work across folders.
	firstCachingXcode = 27
)

// xcodeSettings is a file that xcodebuild adds to the settings of every project (XCODE_XCCONFIG_FILE).
//
// Xcode finds a result again only if the paths in the command are the same, and every chat has its own
// folder. So the compilers are told to write the chat's folder and Xcode's build folder as fixed names.
// Xcode undoes that for warnings and debugging, but not for a test that looks for files next to its own
// source with #filePath, nor in reports of code coverage. Those are compiled with the real paths.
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
SAM_PATHS = $(SAM_BUILDS:standardizepath)=/^builds ` + dir + `=/^chat
SWIFT_OTHER_PREFIX_MAPPINGS = $(SAM_PATHS$(SAM_TARGET)$(SAM_COVERAGE))
CLANG_OTHER_PREFIX_MAPPINGS = $(SAM_PATHS$(SAM_TARGET)$(SAM_COVERAGE))
`
}

func xcodeSettingsFile(dir string) string { return filepath.Join(dir, "cache", "sam.xcconfig") }

// buildCaches are the copies that root keeps, one for each project.
type buildCaches struct{ layout Layout }

// buildCachesInUse is held by whoever copies, replaces or deletes one.
var buildCachesInUse sync.Mutex

func (c buildCaches) root() string { return filepath.Join(c.layout.Root, "caches", "xcode") }

// of is the place for a chat's project. The record is SAM's own: a chat cannot name another project.
func (c buildCaches) of(workspaceID string) (string, error) {
	var slot Slot
	if err := readJSON(c.layout.SlotFile(workspaceID), &slot); err != nil {
		return "", err
	}
	return filepath.Join(c.root(), slot.ProjectID), validWorkspaceID(slot.ProjectID)
}

// tidy deletes what no chat used for as long as kept files stay, and everything if the disk is nearly
// full: it only saves time.
func (c buildCaches) tidy(oldest time.Time, crowded func() bool) {
	entries, _ := os.ReadDir(c.root()) // none on Linux
	if len(entries) == 0 {
		return
	}
	buildCachesInUse.Lock()
	defer buildCachesInUse.Unlock()
	all := crowded()
	for _, entry := range entries {
		if info, err := entry.Info(); all || (err == nil && info.ModTime().Before(oldest)) {
			if err := os.RemoveAll(filepath.Join(c.root(), entry.Name())); err != nil {
				slog.Error("machine: compiled results not deleted", "projectId", entry.Name(), "error", err)
			}
		}
	}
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
	if reusesBuilds(newHostTools().xcode(ctx)) {
		settings = xcodeSettings(dir)
		if err := a.copyKeptBuilds(ctx, workspaceID, filepath.Join(fresh, "xcode")); err != nil {
			slog.Warn("machine: this workspace compiles everything itself", "workspaceId", workspaceID, "error", err)
		}
	}
	if err := os.WriteFile(filepath.Join(fresh, filepath.Base(xcodeSettingsFile(dir))), []byte(settings), 0o600); err != nil {
		return err
	}
	owner := strconv.Itoa(firstUserID + number)
	return errors.Join(give(ctx, owner+":"+owner, fresh), os.Rename(fresh, folder))
}

func (a accountLauncher) copyKeptBuilds(ctx context.Context, workspaceID, to string) error {
	kept, err := buildCaches{a.layout}.of(workspaceID)
	if err != nil {
		return err
	}
	buildCachesInUse.Lock()
	defer buildCachesInUse.Unlock()
	if !exists(kept) {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, buildCacheTimeout)
	defer cancel()
	if err := command(ctx, "/bin/cp", "-cR", kept, to); err != nil {
		return errors.Join(err, os.RemoveAll(to))
	}
	now := time.Now()
	return os.Chtimes(kept, now, now)
}

// keepBuilds keeps what a chat compiled, if that is more than what is there from others. The chat's
// processes are gone. The copy is made as the chat, which cannot read more than the chat could, in a
// folder that only the chat's user can open. Then root takes it over.
func (a accountLauncher) keepBuilds(ctx context.Context, workspaceID string, number int) error {
	from := filepath.Join(a.layout.Chats(), strconv.Itoa(number), "cache", "xcode")
	if !exists(from) {
		return nil
	}
	caches := buildCaches{a.layout}
	kept, err := caches.of(workspaceID)
	if err != nil {
		return err
	}
	buildCachesInUse.Lock()
	defer buildCachesInUse.Unlock()
	fresh := filepath.Join(a.layout.Root, "caches", "new")
	// The chat's user passes through these to its own folder, and sees nothing else.
	for path, mode := range map[string]os.FileMode{filepath.Dir(fresh): 0o711, caches.root(): 0o700} {
		if err := errors.Join(os.MkdirAll(path, mode), os.Chmod(path, mode)); err != nil {
			return err
		}
	}
	if err := errors.Join(removeLocked(ctx, fresh), os.Mkdir(fresh, 0o700), os.Chown(fresh, firstUserID+number, firstUserID+number)); err != nil {
		return err
	}
	defer func() { _ = removeLocked(context.WithoutCancel(ctx), fresh) }()
	copied := filepath.Join(fresh, "xcode")
	if err := runFor(ctx, a.as(number, "/bin/cp", "-cR", from, copied), buildCacheTimeout); err != nil {
		return fmt.Errorf("copy: %w", err)
	}
	if err := os.Chown(fresh, 0, 0); err != nil {
		return err
	}
	size, err := takeOver(copied, 0)
	if err != nil {
		return err
	}
	if err := command(ctx, "/bin/chmod", "-RN", fresh); err != nil {
		return err
	}
	before, err := takeOver(kept, 0)
	switch {
	case err != nil && !errors.Is(err, os.ErrNotExist):
		return err
	case size > buildCacheLimit:
		return os.RemoveAll(kept)
	case size <= before:
		return nil
	}
	now := time.Now()
	return errors.Join(os.RemoveAll(kept), os.Rename(copied, kept), os.Chtimes(kept, now, now))
}

// takeOver makes everything in a folder the owner's alone and returns how much disk it uses. Xcode
// keeps folders and plain files. Whatever else is there, such as a link to somewhere, goes.
func takeOver(folder string, owner int) (int64, error) {
	var size int64
	err := filepath.WalkDir(folder, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || (!info.IsDir() && (!info.Mode().IsRegular() || stat.Nlink != 1)) {
			return os.Remove(path)
		}
		mode := os.FileMode(0o600)
		if info.IsDir() {
			mode = 0o700
		}
		size += stat.Blocks * 512
		return errors.Join(os.Lchown(path, owner, owner), os.Chmod(path, mode))
	})
	return size, err
}

// reusesBuilds says whether this version of Xcode can. Without Xcode there is none.
func reusesBuilds(version string) bool {
	major, _, _ := strings.Cut(version, ".")
	number, err := strconv.Atoi(major)
	return err == nil && number >= firstCachingXcode
}
