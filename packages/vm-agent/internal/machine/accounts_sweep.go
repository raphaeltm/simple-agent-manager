package machine

// A chat's user can leave files wherever it may write, and they keep its user ID after it ends, so the
// next chat with the number would own them. macOS also lets anyone give a file of another user a
// further name in a folder it can write to. So when a number is released, every folder others can
// reach is walked for the files of its user. Each file is first closed to all (mode 0) through an open
// descriptor, which holds for every name it has, also those the walk never finds; a file that keeps a
// name somewhere else is emptied as well. Then its name here goes.
//
// The walk goes from folder to folder by descriptors, never by path, and looks at each entry without
// following links, so nobody can send it elsewhere by swapping a folder for a link while it walks.
// A folder changes its change time (ctime) when an entry is added, renamed or removed, and nobody
// but the kernel can set it. A walk that ends is followed by a check of every folder: one changed
// since the walk before began is looked at again, until a check finds none changed. Files can then
// not have been moved past the walk.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"
)

const (
	// sweepBatch is how many entries of a folder are read at once.
	sweepBatch = 1024
	// sweepMaxDepth bounds how deep the walk goes: two descriptors a level, well within the Mac's
	// limit. A folder deeper than that cannot be looked at, and the numbers wait.
	sweepMaxDepth = 512
	// sweepClockSlack allows for the kernel stamping a change from a clock that lags the one the walk
	// reads by up to a tick. A folder changed that close before a round began counts as changed, so
	// the checks of a folder that has just changed repeat for at most this long. Only root can set
	// the clock back while the walk runs.
	sweepClockSlack = 50 * time.Millisecond
	// sweepStuckLimit bounds how many paths are kept of what could not be removed.
	sweepStuckLimit = 10
)

// sweepUsers are the user IDs whose files a walk removes.
type sweepUsers map[uint32]bool

type inodeKey struct{ dev, ino uint64 }

// sweepTally is what a walk did with the files of one user.
type sweepTally struct {
	removed int
	// emptied counts files whose last name here went while they still had names elsewhere: they are
	// empty, and closed to all.
	emptied int
	stuck   []string // what could not be removed, up to sweepStuckLimit
	stuckN  int
}

// sweepWalk walks folders for the files of users, and removes them.
type sweepWalk struct {
	users sweepUsers
	// verify: look only at the entries of folders changed at or after since, which the walk did not
	// change itself.
	verify bool
	since  time.Time
	ours   map[inodeKey]unix.Timespec
	// skip leaves out a folder, such as one macOS lets no service into.
	skip func(path string, st *unix.Stat_t) bool
	// protected says whether a folder that could not be opened is one macOS keeps from everyone. st is
	// what the walk knows of it, nil when it could not even look at it.
	protected func(path string, st *unix.Stat_t, err error) bool

	// walked, when set, hears of each folder whose entries were gone through; tests use it.
	walked func(path string)
	// collect, when set, hears of each folder before the walk goes in, and keeps it out by saying so.
	collect func(path string, st *unix.Stat_t) bool
	// onlyUnlink leaves a file that has names elsewhere as it is and only takes this name away, for a
	// walk while those names may be in files a sleeping chat keeps.
	onlyUnlink bool

	tally   map[uint32]*sweepTally
	blind   []string // folders it could not look into
	skipped []string // folders macOS keeps from it, which it leaves out
	changed int      // folders found changed since `since`
	entries int
}

func newSweepWalk(users sweepUsers) *sweepWalk {
	return &sweepWalk{
		users:     users,
		ours:      map[inodeKey]unix.Timespec{},
		skip:      func(string, *unix.Stat_t) bool { return false },
		protected: func(string, *unix.Stat_t, error) bool { return false },
		tally:     map[uint32]*sweepTally{},
	}
}

func keyOf(st *unix.Stat_t) inodeKey { return inodeKey{uint64(st.Dev), st.Ino} }

func isDir(st *unix.Stat_t) bool     { return st.Mode&unix.S_IFMT == unix.S_IFDIR }
func isRegular(st *unix.Stat_t) bool { return st.Mode&unix.S_IFMT == unix.S_IFREG }

// gone says whether an entry went, or was swapped for something else, between two looks at it. The
// folder it was in changed then, which the next check sees.
func gone(err error) bool {
	return errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR)
}

func (w *sweepWalk) of(uid uint32) *sweepTally {
	t := w.tally[uid]
	if t == nil {
		t = &sweepTally{}
		w.tally[uid] = t
	}
	return t
}

func (w *sweepWalk) stuckAt(uid uint32, path string, err error) {
	t := w.of(uid)
	if t.stuckN++; len(t.stuck) < sweepStuckLimit {
		t.stuck = append(t.stuck, fmt.Sprintf("%s: %v", path, err))
	}
}

func (w *sweepWalk) couldNotLook(path string, st *unix.Stat_t, err error) {
	if w.protected(path, st, err) {
		w.skipped = append(w.skipped, path)
		return
	}
	w.blind = append(w.blind, fmt.Sprintf("%s: %v", path, err))
}

// changedSince says whether a folder's entries may have changed since the walk before began.
func (w *sweepWalk) changedSince(st *unix.Stat_t) bool {
	if ours, ok := w.ours[keyOf(st)]; ok && ours == st.Ctim {
		return false // what the walk itself did there
	}
	return !time.Unix(st.Ctim.Unix()).Before(w.since.Add(-sweepClockSlack))
}

// root walks one folder and what is below it on the same file system. done, when given, says which
// folders right in the root were walked by an earlier try of the same walk, and finished hears of
// each that this one walks to the end. Only an ended context stops it with an error.
func (w *sweepWalk) root(ctx context.Context, root string, done func(name string) bool, finished func(name string)) error {
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if errors.Is(err, unix.ENOENT) {
		return nil
	}
	if err != nil {
		w.couldNotLook(root, nil, err)
		return nil
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		unix.Close(fd)
		w.couldNotLook(root, nil, err)
		return nil
	}
	return w.dir(ctx, fd, root, &st, uint64(st.Dev), 0, done, finished)
}

// dir walks the folder open at fd, and owns fd.
func (w *sweepWalk) dir(ctx context.Context, fd int, path string, st *unix.Stat_t, dev uint64, depth int, done func(string) bool, finished func(string)) error {
	folder := os.NewFile(uintptr(fd), path)
	defer folder.Close()
	if err := ctx.Err(); err != nil {
		return err
	}
	look := !w.verify || w.changedSince(st)
	if look && w.verify {
		w.changed++
	}
	touched := false
	for {
		entries, readErr := folder.ReadDir(sweepBatch)
		for _, entry := range entries {
			if w.entries++; w.entries%sweepBatch == 0 && ctx.Err() != nil {
				return ctx.Err()
			}
			if !look && !entry.IsDir() {
				continue // an unchanged folder: only what is below its folders may have changed
			}
			name := entry.Name()
			var es unix.Stat_t
			if err := unix.Fstatat(fd, name, &es, unix.AT_SYMLINK_NOFOLLOW); err != nil {
				if !gone(err) {
					w.couldNotLook(filepath.Join(path, name), nil, err)
				}
				continue
			}
			child := filepath.Join(path, name)
			if !isDir(&es) {
				if look && w.users[es.Uid] && w.remove(fd, child, name, &es) {
					touched = true
				}
				continue
			}
			if uint64(es.Dev) != dev || w.skip(child, &es) || (depth == 0 && done != nil && done(name)) {
				continue // another file system, a folder left out, or walked by an earlier try
			}
			if w.collect != nil && w.collect(child, &es) {
				continue
			}
			if err := w.subdir(ctx, fd, child, name, &es, dev, depth+1); err != nil {
				return err
			}
			if depth == 0 && finished != nil {
				finished(name)
			}
			// A folder of the user goes when it is empty. One with files of others stays: the check
			// looks only for files.
			if look && w.users[es.Uid] && w.unlinkSame(fd, child, name, &es, unix.AT_REMOVEDIR) {
				touched = true
			}
		}
		if errors.Is(readErr, io.EOF) || (readErr == nil && len(entries) == 0) {
			break
		}
		if readErr != nil {
			w.couldNotLook(path, st, readErr)
			break
		}
	}
	if touched {
		var after unix.Stat_t
		if err := unix.Fstat(fd, &after); err == nil {
			w.ours[keyOf(&after)] = after.Ctim
		}
	}
	if w.walked != nil {
		w.walked(path)
	}
	return nil
}

func (w *sweepWalk) subdir(ctx context.Context, parent int, path, name string, es *unix.Stat_t, dev uint64, depth int) error {
	if depth > sweepMaxDepth {
		w.blind = append(w.blind, fmt.Sprintf("%s: more than %d folders deep", path, sweepMaxDepth))
		return nil
	}
	fd, err := unix.Openat(parent, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if gone(err) {
		return nil
	}
	if err != nil {
		w.couldNotLook(path, es, err)
		return nil
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || keyOf(&st) != keyOf(es) {
		unix.Close(fd) // swapped since it was looked at: its folder changed
		return nil
	}
	return w.dir(ctx, fd, path, &st, dev, depth, nil, nil)
}

// remove takes the name of a file of a user away. A regular file is first closed to all, and emptied
// when it has more names than this one.
func (w *sweepWalk) remove(parent int, path, name string, es *unix.Stat_t) bool {
	if !isRegular(es) || (w.onlyUnlink && es.Nlink > 1) {
		return w.unlinkSame(parent, path, name, es, 0)
	}
	fd, err := unix.Openat(parent, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if gone(err) {
		return false
	}
	if errors.Is(err, unix.EACCES) && es.Nlink == 1 {
		return w.unlinkSame(parent, path, name, es, 0) // no need to empty a file whose only name goes
	}
	if err != nil {
		w.stuckAt(es.Uid, path, err)
		return false
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || keyOf(&st) != keyOf(es) || !isRegular(&st) || st.Uid != es.Uid {
		return false // swapped since it was looked at
	}
	if err := unlockFile(fd, &st); err != nil {
		w.stuckAt(st.Uid, path, err)
		return false
	}
	// A file with names elsewhere is emptied too, through a descriptor opened before its mode goes.
	writer := -1
	if st.Nlink > 1 {
		writer = w.writer(parent, path, name, &st)
	}
	if err := unix.Fchmod(fd, 0); err != nil {
		w.stuckAt(st.Uid, path, err)
	}
	if writer >= 0 {
		if err := unix.Ftruncate(writer, 0); err != nil {
			w.stuckAt(st.Uid, path, err)
		}
		unix.Close(writer)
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
func (w *sweepWalk) writer(parent int, path, name string, st *unix.Stat_t) int {
	fd, err := unix.Openat(parent, name, unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		if !gone(err) {
			w.stuckAt(st.Uid, path, err)
		}
		return -1
	}
	var now unix.Stat_t
	if err := unix.Fstat(fd, &now); err != nil || keyOf(&now) != keyOf(st) {
		unix.Close(fd)
		return -1
	}
	return fd
}

// unlinkSame removes a name when it still names the entry that was looked at. When that is refused,
// the locks a user can set are cleared from the entry, which goes, and from its folder, which is
// locked again after, and it is tried once more; a second refusal makes the number wait.
func (w *sweepWalk) unlinkSame(parent int, path, name string, es *unix.Stat_t, flags int) bool {
	var now unix.Stat_t
	if err := unix.Fstatat(parent, name, &now, unix.AT_SYMLINK_NOFOLLOW); err != nil || keyOf(&now) != keyOf(es) {
		return false
	}
	err := unix.Unlinkat(parent, name, flags)
	if errors.Is(err, unix.EPERM) {
		relock, _ := unlockFolder(parent)
		if unlockErr := unlockEntry(parent, name, &now); unlockErr != nil && !gone(unlockErr) {
			err = errors.Join(err, unlockErr)
		} else {
			err = unix.Unlinkat(parent, name, flags)
		}
		if relock != nil {
			relock()
		}
	}
	switch {
	case err == nil:
		w.of(es.Uid).removed++
		return true
	case gone(err), flags&unix.AT_REMOVEDIR != 0 && (errors.Is(err, unix.ENOTEMPTY) || errors.Is(err, unix.EEXIST)):
		return false
	}
	w.stuckAt(es.Uid, path, err)
	return false
}
