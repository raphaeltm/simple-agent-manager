package machine

// Folders deeper than the walk keeps open on its way down, reached again from their root.

import (
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// deepFolder is a folder the walk reached too deep to go into at once.
type deepFolder struct {
	path   string
	key    inodeKey
	full   bool
	own    bool   // below the chat folder of a number walked for
	ownUID uint32 // the user of that number
}

// reach opens a deep folder again from its root, by the names on its path, without following links,
// and the folder it is in. One that went or was swapped on the way is left to the next round.
func (w *sweepWalk) reach(root string, f deepFolder) (parent, fd int, st unix.Stat_t, ok bool) {
	rel, err := filepath.Rel(root, f.path)
	if err != nil {
		w.couldNotLook(f.path, nil, err)
		return -1, -1, st, false
	}
	names := strings.Split(rel, string(filepath.Separator))
	parent, err = unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	for _, name := range names[:len(names)-1] {
		if err != nil {
			break
		}
		var next int
		next, err = unix.Openat(parent, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		unix.Close(parent)
		parent = next
	}
	fd = -1
	if err == nil {
		fd, err = unix.Openat(parent, names[len(names)-1], unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		if err == nil {
			err = unix.Fstat(fd, &st)
		}
	}
	if err == nil && keyOf(&st) != f.key {
		err = unix.ENOENT // swapped on the way
	}
	if err != nil {
		if fd >= 0 {
			unix.Close(fd)
		}
		if parent >= 0 {
			unix.Close(parent)
		}
		if !gone(err) {
			w.couldNotLook(f.path, nil, err)
		}
		return -1, -1, st, false
	}
	return parent, fd, st, true
}
