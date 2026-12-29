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
// but the kernel can set it. A walk that ends is followed by checks of every folder: one changed since
// the round before began is looked at again, also when the walk changed it itself, since a file moved
// there in the same tick of the clock leaves the same time. The checks end with one that finds no
// folder changed, or nothing of the users in those that did (sweepPass.run says why that is enough).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

const (
	// sweepBatch is how many entries of a folder are read at once.
	sweepBatch = 1024
	// sweepMaxDepth bounds how many folders the walk keeps open on its way down, one a level, well
	// within the Mac's limit. A folder deeper than that is walked after the rest, reached again from
	// its root.
	sweepMaxDepth = 512
	// sweepRelists bounds how often a folder in which an entry went between listing and looking at it
	// is listed again in one round. Others make and remove files all the time; a folder in which entries
	// still go after that is looked at again in the next round.
	sweepRelists = 3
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
	// takenAway counts folders of the user that keep files of others: they are root's now (takenAwayMode).
	takenAway int
	// found counts the entries of the user removed in this walk.
	found int
}

// sweepParent is the folder a folder was in, and the round that last came upon it there.
type sweepParent struct {
	key   inodeKey
	round int
}

// sweepWalk walks folders for the files of users, and removes them.
type sweepWalk struct {
	users sweepUsers
	// verify: look only at the entries of folders changed at or after since.
	verify bool
	since  time.Time
	// skip leaves out a folder, such as one macOS lets no service into.
	skip func(path string, st *unix.Stat_t) bool
	// ownFolders are the chat folders of the numbers walked for. Below them files of the users are
	// closed, emptied and removed as anywhere, but no folder is removed or taken away, and a folder the
	// walk cannot look into is left out: the release deletes each of them next (deleteSlotDir, vacate),
	// and the link that holds the number goes only after it. own: the walk is below one of them now.
	ownFolders map[inodeKey]bool
	own        bool
	// protected says whether a folder that could not be opened is one macOS keeps from everyone. st is
	// what the walk knows of it, nil when it could not even look at it.
	protected func(path string, st *unix.Stat_t, err error) bool

	// walked, when set, hears of each folder whose entries were gone through, and looked of each whose
	// files were looked at; tests use them.
	walked, looked func(path string)
	// listed, when set, hears of each batch of entries read from a folder, before they are looked at,
	// and unlinking of each file and folder of the users just before its name goes; tests use them.
	listed, unlinking func(path string)
	// collect, when set, hears of each folder before the walk goes in, and keeps it out by saying so.
	collect func(path string, st *unix.Stat_t) bool
	// onlyUnlink leaves a file that has names elsewhere as it is and only takes this name away, for a
	// walk while those names may be in files a sleeping chat keeps.
	onlyUnlink bool

	tally   map[uint32]*sweepTally
	blind   []string // folders it could not look into
	skipped []string // folders macOS keeps from it, which it leaves out
	changed int      // folders found changed since `since`
	found   int      // entries of the users it removed
	entries int
	// parents holds the folder each folder was in when a round of the same pass last came upon it, and
	// that round; round is this walk's.
	parents map[inodeKey]sweepParent
	round   int
	// missed counts entries that went between two looks at them however often their folder was listed
	// again, and deep folders that could not be reached again: this round proves nothing of them.
	missed int
	deep   []deepFolder
	// later holds folders of released users left while deeper folders below them were still to walk;
	// they are left again once those are done.
	later []deepFolder
	// went: an entry went, or was swapped, between being looked at and being removed.
	went  bool
	taken []takenFolder // folders given to root in this walk
}

func newSweepWalk(users sweepUsers) *sweepWalk {
	return &sweepWalk{
		users:     users,
		skip:      func(string, *unix.Stat_t) bool { return false },
		protected: func(string, *unix.Stat_t, error) bool { return false },
		tally:     map[uint32]*sweepTally{},
	}
}

var errTooDeep = errors.New("deeper than the walk goes")

// sweepDepthLimit is how many folders deep the walk goes below the root of the file system at most.
// A folder deeper makes the numbers of the pass wait, with its path named. Tests lower it.
var sweepDepthLimit = 4096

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
	if w.own {
		return // its chat's folder goes next with all of it, and holds the number until then
	}
	if w.protected(path, st, err) {
		w.skipped = append(w.skipped, path)
		return
	}
	w.blind = append(w.blind, fmt.Sprintf("%s: %v", path, err))
}

// changedSince says whether a folder's entries may have changed since the round before began.
func (w *sweepWalk) changedSince(st *unix.Stat_t) bool {
	return !time.Unix(st.Ctim.Unix()).Before(w.since.Add(-sweepClockSlack))
}

// root walks one folder and what is below it on the same file system. Only an ended context stops it
// with an error.
func (w *sweepWalk) root(ctx context.Context, root string) error {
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
	dev := uint64(st.Dev)
	w.deep, w.later = w.deep[:0], w.later[:0]
	if err := w.dir(ctx, fd, root, &st, dev, 0, false); err != nil {
		return err
	}
	// Folders deeper than sweepMaxDepth below the root are walked after it, each reached again from
	// the root one folder at a time, so that no more than two are open at once on the way.
	for len(w.deep) > 0 {
		next := w.deep[len(w.deep)-1]
		w.deep = w.deep[:len(w.deep)-1]
		parent, fd, st, ok := w.reach(root, next)
		if !ok {
			// It went, or a folder on the way did. The next round looks at it wherever it is now, and
			// below it, as at a folder moved there.
			delete(w.parents, next.key)
			w.missed++
			continue
		}
		if uint64(st.Dev) != dev {
			unix.Close(fd)
			unix.Close(parent)
			continue
		}
		queued := len(w.deep)
		w.own = next.own
		err := w.dir(ctx, fd, next.path, &st, dev, 0, next.full)
		if err == nil {
			w.leave(parent, next.path, filepath.Base(next.path), &st, len(w.deep) > queued)
			w.went = false
		}
		w.own = false
		unix.Close(parent)
		if err != nil {
			return err
		}
	}
	// The folders left for deeper ones are left now, deepest first, so that each is empty by its turn.
	slices.SortStableFunc(w.later, func(x, y deepFolder) int {
		return strings.Count(y.path, string(filepath.Separator)) - strings.Count(x.path, string(filepath.Separator))
	})
	for _, f := range w.later {
		if err := ctx.Err(); err != nil {
			return err
		}
		parent, fd, st, ok := w.reach(root, f)
		if !ok {
			w.missed++ // it moved: this round proves nothing of it
			continue
		}
		unix.Close(fd)
		w.leave(parent, f.path, filepath.Base(f.path), &st, false)
		w.went = false
		unix.Close(parent)
	}
	return nil
}

// leave removes a folder of a released user that is empty by now, and takes over one that keeps files
// of others, so that the next chat with the number has no folder of its own there. One with deeper
// folders still to walk below it is left for the next round, when they are gone.
func (w *sweepWalk) leave(parent int, path, name string, es *unix.Stat_t, pending bool) {
	if w.own || !w.users[es.Uid] || isTakenAway(es) {
		return // in a released chat's folder, not the users', or taken away already (removeTakenAway removes it once empty)
	}
	if w.unlinking != nil {
		w.unlinking(path)
	}
	w.went = false
	if w.unlinkSame(parent, path, name, es, unix.AT_REMOVEDIR) {
		w.removedOf(es.Uid)
		return
	}
	if w.went {
		// It was renamed or swapped just now, after the walk went through it: this round proves nothing
		// of it wherever it is (removed or taken away in the next check, as its folder changed).
		w.missed++
		return
	}
	if pending {
		w.later = append(w.later, deepFolder{path: path, key: keyOf(es)})
		return
	}
	w.takeAway(parent, path, name, es)
}

// deepFolder is a folder the walk reached too deep to go into at once.
type deepFolder struct {
	path string
	key  inodeKey
	full bool
	own  bool // below the chat folder of a number walked for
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

// dir walks the folder open at fd, and owns fd. full: look at every entry below it, as in the walk,
// since in a check it is a folder that came here since the round before. An entry that went between
// listing and looking at it may have been moved within the folder: the folder is listed again, at
// most sweepRelists times.
func (w *sweepWalk) dir(ctx context.Context, fd int, path string, st *unix.Stat_t, dev uint64, depth int, full bool) error {
	folder := os.NewFile(uintptr(fd), path)
	defer folder.Close()
	if err := ctx.Err(); err != nil {
		return err
	}
	look := full || !w.verify || w.changedSince(st)
	if look && w.verify {
		w.changed++
	}
	if look && w.looked != nil {
		w.looked(path)
	}
	entered := map[inodeKey]bool{} // folders this one's listings went into, which a listing again skips
	for listing := 0; ; listing++ {
		vanished, err := w.list(ctx, folder, fd, path, st, dev, depth, full, look, entered)
		if err != nil {
			return err
		}
		if !vanished {
			break
		}
		if listing == sweepRelists {
			w.missed++
			break
		}
		if _, err := folder.Seek(0, io.SeekStart); err != nil {
			w.couldNotLook(path, st, err)
			break
		}
	}
	if w.walked != nil {
		w.walked(path)
	}
	return nil
}

// list goes once through the entries of the folder open at fd, and says whether one went between
// listing and looking at it. entered holds the folders an earlier listing of it went into, which are
// not gone into twice.
func (w *sweepWalk) list(ctx context.Context, folder *os.File, fd int, path string, st *unix.Stat_t, dev uint64, depth int, full, look bool, entered map[inodeKey]bool) (vanished bool, err error) {
	here := keyOf(st)
	for {
		entries, readErr := folder.ReadDir(sweepBatch)
		if w.listed != nil && len(entries) > 0 {
			w.listed(path)
		}
		for _, entry := range entries {
			if w.entries++; w.entries%sweepBatch == 0 && ctx.Err() != nil {
				return vanished, ctx.Err()
			}
			if !look && !entry.IsDir() {
				continue // an unchanged folder: only what is below its folders may have changed
			}
			name := entry.Name()
			var es unix.Stat_t
			if err := unix.Fstatat(fd, name, &es, unix.AT_SYMLINK_NOFOLLOW); err != nil {
				if gone(err) {
					vanished = true
				} else {
					w.couldNotLook(filepath.Join(path, name), nil, err)
				}
				continue
			}
			child := filepath.Join(path, name)
			if !isDir(&es) {
				if look && w.users[es.Uid] && w.remove(fd, child, name, &es) {
					w.removedOf(es.Uid)
				}
				if w.went {
					w.went, vanished = false, true // it may be in this folder under another name
				}
				continue
			}
			if uint64(es.Dev) != dev || w.skip(child, &es) || entered[keyOf(&es)] {
				continue // another file system, a folder left out, or one this folder's listing went into
			}
			entered[keyOf(&es)] = true
			if w.collect != nil && w.collect(child, &es) {
				continue
			}
			// A folder moved here since the round before keeps its own change time, and so do those
			// below it: all of it is looked at.
			moved := full
			if w.parents != nil {
				was, ok := w.parents[keyOf(&es)]
				if w.verify && (!ok || was.key != here) {
					moved = true
				}
				w.parents[keyOf(&es)] = sweepParent{here, w.round}
			}
			if depth+1 > sweepMaxDepth {
				if strings.Count(child, string(filepath.Separator)) > sweepDepthLimit {
					w.couldNotLook(child, &es, errTooDeep)
					continue
				}
				w.deep = append(w.deep, deepFolder{path: child, key: keyOf(&es), full: moved, own: w.own || w.ownFolders[keyOf(&es)]})
				continue
			}
			gotIn, err := w.enter(ctx, fd, child, name, &es, dev, depth+1, moved)
			if err != nil {
				return vanished, err
			}
			if !gotIn {
				// It went or was swapped before the walk got in: the listing again looks for it, and the
				// next round looks into it wherever it is, as at a folder moved there.
				delete(entered, keyOf(&es))
				delete(w.parents, keyOf(&es))
				vanished = true
			}
		}
		if errors.Is(readErr, io.EOF) || (readErr == nil && len(entries) == 0) {
			return vanished, nil
		}
		if readErr != nil {
			w.couldNotLook(path, st, readErr)
			return vanished, nil
		}
	}
}

func (w *sweepWalk) removedOf(uid uint32) {
	w.found++
	w.of(uid).found++
}

// enter walks a folder below and then leaves it, and says whether it got in. The chat folder of a
// number walked for, and all below it, is walked as one of its own (ownFolders).
func (w *sweepWalk) enter(ctx context.Context, parent int, path, name string, es *unix.Stat_t, dev uint64, depth int, full bool) (bool, error) {
	wasOwn := w.own
	defer func() { w.own = wasOwn }()
	w.own = w.own || w.ownFolders[keyOf(es)]
	queued := len(w.deep)
	gotIn, err := w.subdir(ctx, parent, path, name, es, dev, depth, full)
	if err != nil || !gotIn {
		return gotIn, err
	}
	w.leave(parent, path, name, es, len(w.deep) > queued)
	w.went = false // a folder walked already that moved since: what was in it was looked at
	return true, nil
}

// subdir walks a folder below, and says whether it got in: one that went or was swapped since it was
// looked at was not gone into.
func (w *sweepWalk) subdir(ctx context.Context, parent int, path, name string, es *unix.Stat_t, dev uint64, depth int, full bool) (bool, error) {
	fd, err := unix.Openat(parent, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if gone(err) {
		return false, nil
	}
	if err != nil {
		w.couldNotLook(path, es, err)
		return true, nil
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || keyOf(&st) != keyOf(es) {
		unix.Close(fd)
		return false, nil
	}
	return true, w.dir(ctx, fd, path, &st, dev, depth, full)
}

// rootUID and rootGID are who a folder taken away from a released user is given to: root and wheel,
// never the folder's old group, which the next chat on the number could share. Tests give their own.
var (
	rootUID = 0
	rootGID = 0
)

// takenAwayMode is the mode of a folder taken away: nobody may add or remove names, and nobody gains
// anything. Others keep the reading and entering they had, so a chat can still reach and change its
// own files in there; a folder closed to others stays closed.
func takenAwayMode(old uint32) uint32 {
	return 0o500 | old&0o005
}

// isTakenAway says whether a folder has the owner and mode that takeAway gives.
func isTakenAway(st *unix.Stat_t) bool {
	mode := uint32(st.Mode) & 0o7777
	return isDir(st) && int(st.Uid) == rootUID && int(st.Gid) == rootGID && mode == takenAwayMode(mode)
}

// takenFolder is a folder given to root because it kept files of others. The pass after the one that
// took it removes it once it is empty, so these do not pile up (removeTakenAway).
type takenFolder struct {
	Path string `json:"path"`
	Dev  uint64 `json:"dev"`
	Ino  uint64 `json:"ino"`
}

// takeAway gives a folder of a user that keeps files of others to root (takenAwayMode).
func (w *sweepWalk) takeAway(parent int, path, name string, es *unix.Stat_t) {
	fd, err := unix.Openat(parent, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if gone(err) {
		return
	}
	if err != nil {
		w.stuckAt(es.Uid, path, err)
		return
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || keyOf(&st) != keyOf(es) || st.Uid != es.Uid {
		return // swapped, or already taken away
	}
	// The access list goes first: an entry for the user would still let the next chat add or remove
	// names, and a folder that is root's already is not taken away again, so one left would stay.
	err = dropACL(fd)
	if err == nil {
		err = unix.Fchown(fd, rootUID, rootGID)
	}
	if err == nil {
		err = unix.Fchmod(fd, takenAwayMode(uint32(st.Mode)&0o7777))
	}
	if err != nil {
		w.stuckAt(es.Uid, path, err)
		return
	}
	w.of(es.Uid).takenAway++
	w.taken = append(w.taken, takenFolder{Path: path, Dev: uint64(st.Dev), Ino: st.Ino})
}

// removeTakenAway removes a folder that was taken away, once nothing is left in it, and says whether
// it is gone or no longer the one taken away, so that it need not be looked at again. It goes to the
// folder from "/" one name at a time without following links, and checks it is the same folder,
// still root's with the mode takeAway gave, before it removes it.
func removeTakenAway(f takenFolder) bool {
	parent, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return false
	}
	dir, name := filepath.Split(filepath.Clean(f.Path))
	for _, step := range strings.Split(strings.Trim(dir, "/"), "/") {
		if step == "" {
			continue
		}
		next, err := unix.Openat(parent, step, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		unix.Close(parent)
		if err != nil {
			return gone(err)
		}
		parent = next
	}
	defer unix.Close(parent)
	var st unix.Stat_t
	if err := unix.Fstatat(parent, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return gone(err)
	}
	if keyOf(&st) != (inodeKey{f.Dev, f.Ino}) || !isTakenAway(&st) {
		return true // not the folder taken away any more
	}
	return unix.Unlinkat(parent, name, unix.AT_REMOVEDIR) == nil
}

// remove takes the name of a file of a user away. A regular file is first closed to all, and emptied
// when it has more names than this one.
func (w *sweepWalk) remove(parent int, path, name string, es *unix.Stat_t) bool {
	if !isRegular(es) || (w.onlyUnlink && es.Nlink > 1) {
		return w.unlinkSame(parent, path, name, es, 0)
	}
	fd, err := unix.Openat(parent, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if gone(err) {
		w.went = true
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
	case gone(err):
		w.went = true
		return false
	case flags&unix.AT_REMOVEDIR != 0 && (errors.Is(err, unix.ENOTEMPTY) || errors.Is(err, unix.EEXIST)):
		return false
	}
	w.stuckAt(es.Uid, path, err)
	return false
}
