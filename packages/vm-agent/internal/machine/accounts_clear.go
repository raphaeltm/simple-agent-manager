package machine

// What a chat on a Mac leaves behind, and how it goes.

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
)

// clearAccount ends the user and deletes what it left in the places that are open to every user. The
// next chat with this number must not find any of it.
func (a accountLauncher) clearAccount(ctx context.Context, number int) error {
	if err := a.kill(ctx, number); err != nil {
		return err
	}
	patterns := []string{"/private/var/folders/*/*"}
	for _, folder := range sharedFolders {
		patterns = append(patterns, folder+"/*", folder+"/.*")
	}
	for _, pattern := range patterns {
		found, err := filepath.Glob(pattern)
		if err != nil {
			return err
		}
		for _, path := range found {
			info, err := os.Lstat(path)
			if err != nil {
				continue
			}
			if stat, ok := info.Sys().(*syscall.Stat_t); !ok || int(stat.Uid) != firstUserID+number {
				continue
			}
			// In a user's folder there, macOS keeps its list of the user's apps in a data vault, which
			// nobody can read or delete, root and the user included.
			if err := removeLocked(ctx, path); err != nil && !(strings.HasPrefix(path, "/private/var/folders/") && errors.Is(err, os.ErrPermission)) {
				return err
			}
		}
	}
	return clearShared(ctx, strconv.Itoa(firstUserID+number))
}

// clearShared deletes what the user left in folders that someone else opened to everybody. find holds on
// to the folder it is in, so nobody can send it elsewhere. A folder with files of others in it stays.
// find complains where macOS does not let it in, so what counts is what it still sees. The Mac's keychain
// service has a file for every user in mds/messages, where the user can make no other.
func clearShared(ctx context.Context, id string) error {
	find := func(what ...string) (string, error) {
		args := slices.Concat([]string{"-P", "-x"}, sharedFolders, []string{"-mindepth", "2", "-uid", id, "!", "-path", "/private/var/db/mds/messages/*"}, what)
		found, err := exec.CommandContext(ctx, "/usr/bin/find", args...).Output()
		var ended *exec.ExitError
		if errors.As(err, &ended) && ctx.Err() == nil {
			err = nil
		}
		return string(found), err
	}
	if _, err := find("-delete"); err != nil {
		return err
	}
	left, err := find("!", "-type", "d")
	if err != nil || left == "" {
		return err
	}
	// Whoever has the folder may have locked it since.
	if _, err := find("!", "-type", "d", "-execdir", "/bin/sh", "-c", deleteFromLocked, "sh", "{}", ";"); err != nil {
		return err
	}
	if _, err := find("-delete"); err != nil {
		return err
	}
	if left, err = find("!", "-type", "d"); err != nil || left == "" {
		return err
	}
	first, _, _ := strings.Cut(left, "\n")
	return fmt.Errorf("files of the workspace are still there, such as %s", first)
}

// deleteFromLocked deletes a file from the current folder, which is as locked afterwards as before.
const deleteFromLocked = `locks=$(/usr/bin/stat -f %Of .) || exit
/usr/bin/chflags nouchg,nouappnd . && /bin/rm -f "$1"
/usr/bin/chflags "$locks" .`

// RemoveAll also deletes the users, which macOS allows only a person's own terminal.
func (a accountLauncher) RemoveAll(ctx context.Context) error {
	if runsApart(a.layout) {
		fmt.Println("sam: Docker is being turned on or off from SAM's page. This goes on when that has ended, which can take some minutes.")
	}
	if err := (macDocker{a.layout}).remove(ctx); err != nil {
		return err
	}
	names, err := output(ctx, "/usr/bin/dscl", ".", "-list", "/Users")
	if err != nil {
		return err
	}
	for _, name := range strings.Fields(names) {
		match := accountPattern.FindStringSubmatch(name)
		if match == nil {
			continue
		}
		number, err := strconv.Atoi(match[1])
		if err != nil || number > dockerNumber {
			continue
		}
		if err := a.clearAccount(ctx, number); err != nil {
			return err
		}
		if err := a.deleteAccount(ctx, number); err != nil {
			return fmt.Errorf("macOS did not let this program delete the users that SAM made. In System Settings, under Privacy & Security, Full Disk Access, allow the app you run this in, such as Terminal, and run it again: %w", err)
		}
	}
	return errors.Join(command(ctx, "/sbin/pfctl", "-a", filterAnchor, "-F", "all"),
		command(ctx, "/sbin/pfctl", "-a", samToolsAnchor(), "-F", "all"), allowSchedulesAgain())
}

// removeLocked deletes also what a program locked, which stops even root. Apple's rm unlocks it.
func removeLocked(ctx context.Context, path string) error {
	if err := os.RemoveAll(path); err == nil {
		return nil
	}
	_ = command(ctx, "/bin/rm", "-rf", path)
	return os.RemoveAll(path)
}

// vacate empties the folder of a chat that ended. macOS keeps a few folders of a user, such as
// Pictures and some that it manages itself in the Library, from every background service. They stay
// for the next chat with this number, and go with the uninstall. A chat can only write there what the
// service can delete.
func vacate(ctx context.Context, folder string) error {
	failed := removeLocked(ctx, folder)
	if failed == nil {
		return nil
	}
	if err := onlyGuardedLeft(folder, failed); err != nil {
		return err
	}
	// The last chat owned these, and may have opened them to others or closed them to itself.
	for _, path := range []string{folder, filepath.Join(folder, "home"), filepath.Join(folder, "home", "Library")} {
		if !exists(path) {
			continue
		}
		if err := errors.Join(command(ctx, "/bin/chmod", "-N", path), os.Chmod(path, 0o700)); err != nil {
			return err
		}
	}
	return nil
}

// onlyGuardedLeft returns why deleting failed, unless all that is left are folders of the user's home,
// and in its Library what macOS made and does not even let a service open, such as the containers of
// Apple's developer tools.
func onlyGuardedLeft(folder string, failed error) error {
	home := filepath.Join(folder, "home")
	return filepath.WalkDir(folder, func(path string, entry fs.DirEntry, err error) error {
		switch {
		case strings.HasPrefix(path, filepath.Join(home, "Library")+string(filepath.Separator)) && guarded(path):
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		case err != nil:
			return err
		case entry.IsDir() && (path == folder || path == home || strings.HasPrefix(path, home+string(filepath.Separator))):
			return nil
		}
		return fmt.Errorf("%s is still there: %w", path, failed)
	})
}

// guarded says whether macOS keeps a file or folder from this program, which runs as root.
func guarded(path string) bool {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err == nil {
		_ = file.Close()
	}
	return errors.Is(err, os.ErrPermission)
}

var accountPattern = regexp.MustCompile(`^` + accountPrefix + `(\d+)$`)
