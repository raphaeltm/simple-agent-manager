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
	// ownFolders are the chat folders of the numbers walked for, each with the user of its number.
	// Below one, files of the users are closed, emptied and removed as anywhere, and a folder the walk
	// cannot look into counts as anywhere; a folder of another released user goes or is taken away as
	// anywhere too. Only the folders of that chat's own user stay: the release deletes the chat folder
	// next (deleteSlotDir, vacate), and the link that holds the number goes only after it. own: the
	// walk is below one of them now, that of ownUID.
	ownFolders map[inodeKey]uint32
	own        bool
	ownUID     uint32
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
	kept    []string // folders of the users macOS keeps from being removed, emptied (keptByMacOS)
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
	went bool
	// keptNow: the folder the walk just tried to remove is one macOS keeps (keptByMacOS).
	keptNow bool
	taken   []takenFolder // folders given to root in this walk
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
		w.own, w.ownUID = next.own, next.ownUID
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
	if _, chat := w.ownFolders[keyOf(es)]; chat || (w.own && es.Uid == w.ownUID) || !w.users[es.Uid] || isTakenAway(es) {
		return // a released chat's folder or its own in it, not the users', or taken away already (removeTakenAway removes it once empty)
	}
	if w.unlinking != nil {
		w.unlinking(path)
	}
	w.went, w.keptNow = false, false
	if w.unlinkSame(parent, path, name, es, unix.AT_REMOVEDIR) {
		w.removedOf(es.Uid)
		return
	}
	if w.keptNow {
		return // macOS keeps it for the next chat with the number, emptied; never taken away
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
	if keptBySystem(es) {
		// macOS keeps it for the user, as the next chat's own temporary folder: given to root, that chat
		// could not write in it. It stays the user's, and the number waits for an administrator.
		w.stuckAt(es.Uid, path, errKeptStuck)
		return
	}
	w.takeAway(parent, path, name, es)
}

// errKeptStuck is why a folder macOS keeps for the user is stuck: it still holds something the walk
// could not remove and did not leave out.
var errKeptStuck = errors.New("macOS keeps this folder for the user, and something SAM could not remove is still in it: remove that as an administrator over ssh")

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
	// What a folder macOS keeps holds decides whether it is kept (keptByMacOS), so a check round looks at
	// it whether it changed or not: a file the walk left out in it is left out again.
	look = look || keptBySystem(st)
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
				// A chat folder is one level below its root, never this deep: a deep folder is below one
				// when the folder it is in is.
				w.deep = append(w.deep, deepFolder{path: child, key: keyOf(&es), full: moved, own: w.own, ownUID: w.ownUID})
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
	wasOwn, wasUID := w.own, w.ownUID
	defer func() { w.own, w.ownUID = wasOwn, wasUID }()
	if uid, ok := w.ownFolders[keyOf(es)]; ok {
		w.own, w.ownUID = true, uid
	}
	queued, skipped := len(w.deep), len(w.skipped)
	gotIn, err := w.subdir(ctx, parent, path, name, es, dev, depth, full)
	if err != nil || !gotIn {
		return gotIn, err
	}
	if len(w.skipped) > skipped && w.skipped[len(w.skipped)-1] == path {
		// Left out: macOS keeps it from the walk, and either no chat's user can write in it, or only its
		// own chat's user can reach it (protectedIn).
		return true, nil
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
