package machine

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"

	"golang.org/x/sys/unix"
)

// sweepRoots lists where a release looks for the files of its user: the places open to every user,
// the folders of all chats, which their chats can open to others, and the folders macOS keeps in
// /private/var/folders for SAM's users. One whose owner cannot be read for another reason than that
// it is gone is walked too, so the walk counts it, as a folder it could not look into or one macOS
// keeps from it, rather than leave it out unseen.
// Tests replace it.
var sweepRoots = func(a accountLauncher) []string {
	return slices.Concat(sharedFolders, []string{a.layout.Chats()}, chatsTempFolders())
}

// chatsTemp is where macOS keeps a folder for each user, two levels down; tests point it elsewhere.
var chatsTemp = "/private/var/folders"

// chatsTempFolders lists the folders of SAM's users in chatsTemp. A level that cannot be read, for
// another reason than that it is gone or no folder, is a root itself.
func chatsTempFolders() []string {
	var roots []string
	level := func(path string) []os.DirEntry {
		entries, err := os.ReadDir(path)
		if err != nil && !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, unix.ENOTDIR) {
			roots = append(roots, path)
		}
		return entries
	}
	for _, top := range level(chatsTemp) {
		parent := filepath.Join(chatsTemp, top.Name())
		for _, entry := range level(parent) {
			path := filepath.Join(parent, entry.Name())
			var st unix.Stat_t
			err := fstatatWalk(unix.AT_FDCWD, path, &st, unix.AT_SYMLINK_NOFOLLOW)
			switch {
			case errors.Is(err, unix.ENOENT):
			case err != nil || isDir(&st) && st.Uid >= firstUserID && st.Uid <= firstUserID+accountLimit:
				roots = append(roots, path)
			}
		}
	}
	return roots
}
