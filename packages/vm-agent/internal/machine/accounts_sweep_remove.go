package machine

// How the walk removes an entry of a released user: a file closed to all and emptied first, a name
// removed only while it still names what was looked at.

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"

	"golang.org/x/sys/unix"
)

// remove takes the name of a file of a user away. A regular file is first closed to all, and emptied
// when it has more names than this one.
func (w *sweepWalk) remove(parent int, path, name string, es *unix.Stat_t) bool {
	if !isRegular(es) || (w.onlyUnlink && es.Nlink > 1) {
		return w.unlinkSame(parent, path, name, es, 0)
	}
	fd, err := openEntryAt(parent, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if gone(err) {
		w.went = true
		return false
	}
	if errors.Is(err, unix.EACCES) && es.Nlink == 1 {
		return w.unlinkSame(parent, path, name, es, 0) // no need to empty a file whose only name goes
	}
	if err != nil {
		w.refused(path, es, err)
		return false
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || keyOf(&st) != keyOf(es) || !isRegular(&st) || st.Uid != es.Uid {
		w.went = true
		return false // swapped since it was looked at
	}
	if err := unlockFile(fd, &st); err != nil {
		w.stuckAt(st.Uid, path, err)
		return false
	}
	// The file is emptied too, through a descriptor opened before its mode goes, whatever names it has
	// now: anyone who can write to a folder may give it another name there until this one goes. One
	// that could not be closed or emptied keeps its name, and stays stuck: this name is the only one
	// the walk knows of. Only a caller that is not root is refused the descriptor (tests); a file
	// with no other name then goes as before.
	writer, err := w.writer(parent, name, &st)
	switch {
	case err == nil:
		defer unix.Close(writer)
	case errors.Is(err, unix.EACCES) && st.Nlink == 1:
	case gone(err):
		w.went = true
		return false
	default:
		w.stuckAt(st.Uid, path, err)
		return false
	}
	if err := unix.Fchmod(fd, 0); err != nil {
		w.stuckAt(st.Uid, path, err)
		return false
	}
	if writer >= 0 {
		if err := unix.Ftruncate(writer, 0); err != nil {
			w.stuckAt(st.Uid, path, err)
			return false
		}
	}
	if w.unlinking != nil {
		w.unlinking(path)
	}
	if !w.unlinkSame(parent, path, name, &st, 0) {
		return false
	}
	if err := unix.Fstat(fd, &st); err == nil && st.Nlink > 0 {
		w.of(st.Uid).emptied++
	}
	return true
}

// writer opens a file for writing through a name it has here, after checking it is the same file.
func (w *sweepWalk) writer(parent int, name string, st *unix.Stat_t) (int, error) {
	fd, err := unix.Openat(parent, name, unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, err
	}
	var now unix.Stat_t
	if err := unix.Fstat(fd, &now); err != nil || keyOf(&now) != keyOf(st) {
		unix.Close(fd)
		return -1, unix.ENOENT // swapped since it was looked at
	}
	return fd, nil
}

// unlinkSame removes a name when it still names the entry that was looked at. When that is refused,
// the locks a user can set are cleared from the entry, which goes, and from its folder, which is
// locked again after, and it is tried once more; a second refusal makes the number wait.
func (w *sweepWalk) unlinkSame(parent int, path, name string, es *unix.Stat_t, flags int) bool {
	var now unix.Stat_t
	if err := unix.Fstatat(parent, name, &now, unix.AT_SYMLINK_NOFOLLOW); err != nil || keyOf(&now) != keyOf(es) {
		w.went = true
		return false
	}
	err := unlinkEntryAt(parent, name, flags)
	if errors.Is(err, unix.EPERM) {
		relock, _ := unlockFolder(parent)
		if unlockErr := unlockEntry(parent, name, &now); unlockErr != nil && !gone(unlockErr) {
			err = errors.Join(err, unlockErr)
		} else {
			err = unlinkEntryAt(parent, name, flags)
		}
		if relock != nil {
			relock()
		}
	}
	switch {
	case err == nil:
		w.of(es.Uid).removed++
		return true
	case gone(err):
		w.went = true
		return false
	case flags&unix.AT_REMOVEDIR != 0 && (errors.Is(err, unix.ENOTEMPTY) || errors.Is(err, unix.EEXIST)):
		return false
	}
	if flags&unix.AT_REMOVEDIR != 0 {
		if errors.Is(err, unix.EPERM) && w.keptByMacOS(parent, path, name, &now) {
			w.kept, w.keptNow = append(w.kept, path), true
			return false
		}
		if !keptBySystem(&now) {
			w.stuckAt(es.Uid, path, err) // one macOS keeps is stuck in leave, with its own reason
		}
	} else {
		w.refused(path, es, err)
	}
	return false
}

// keptByMacOS says whether a folder that macOS would not let the walk remove (EPERM) is one macOS keeps
// for the user, as it keeps the folders it makes for each user in /private/var/folders, which come back
// to the next chat with the number: macOS's flag that even root cannot clear, read without following a
// link (st, from Fstatat with AT_SYMLINK_NOFOLLOW); no write for group or others; and nothing left in it
// but what the walk left out. Its user can change neither its mode, flags, access list nor extended
// attributes (macOS refuses each on the test Mac, macOS 27.3), so there is nothing of the chat on it to
// reset. Anything else is stuck.
func (w *sweepWalk) keptByMacOS(parent int, path, name string, st *unix.Stat_t) bool {
	if !keptBySystem(st) || uint32(st.Mode)&0o022 != 0 {
		return false
	}
	fd, err := openEntryAt(parent, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return false
	}
	folder := os.NewFile(uintptr(fd), path)
	defer folder.Close()
	var now unix.Stat_t
	if unix.Fstat(fd, &now) != nil || keyOf(&now) != keyOf(st) {
		return false
	}
	for {
		names, err := folder.Readdirnames(sweepBatch)
		for _, entry := range names {
			if child := filepath.Join(path, entry); !slices.Contains(w.skipped, child) && !slices.Contains(w.kept, child) {
				return false
			}
		}
		if err != nil {
			return errors.Is(err, io.EOF)
		}
	}
}

// openEntryAt opens an entry the walk looked at, and unlinkEntryAt removes its name; tests make them
// refuse.
var (
	openEntryAt   = unix.Openat
	unlinkEntryAt = unix.Unlinkat
)

// refused counts a file the walk could not open or remove as stuck, unless macOS keeps it from the
// walk (EPERM) in a folder it keeps from everybody else too, as it does in the Library of a chat's
// home, closed all the way (protected, inClosedLibrary): vacate leaves those as well. A file with a
// name elsewhere is stuck all the same, since that name may be where others can get at it.
func (w *sweepWalk) refused(path string, es *unix.Stat_t, err error) {
	var folder unix.Stat_t
	if errors.Is(err, unix.EPERM) && es.Nlink <= 1 && unix.Lstat(filepath.Dir(path), &folder) == nil && w.protected(filepath.Dir(path), &folder, err) {
		w.skipped = append(w.skipped, path)
		return
	}
	w.stuckAt(es.Uid, path, err)
}
