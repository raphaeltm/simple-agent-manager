package machine

// Folders of a released user that keep files of others: given to root, and removed once empty.

import (
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"golang.org/x/sys/unix"
)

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
	fd, err := openEntryAt(parent, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if gone(err) {
		w.missed++ // it moved since the walk went through it: this round proves nothing of it
		return
	}
	if err != nil {
		w.stuckAt(es.Uid, path, err)
		return
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || keyOf(&st) != keyOf(es) {
		w.missed++ // another folder has its name now, so it moved too
		return
	}
	if st.Uid != es.Uid {
		return // taken away already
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

func (l Layout) sweepTaken() string { return filepath.Join(l.State(), "sweep-taken.json") }

// tidyTaken removes the folders earlier passes took away that are empty by now, and records those of
// this pass, for the next one.
func (p *sweepPass) tidyTaken() {
	var earlier, kept []takenFolder
	if data, err := os.ReadFile(p.layout.sweepTaken()); err == nil {
		if err := json.Unmarshal(data, &earlier); err != nil {
			slog.Warn("machine: could not read the folders taken away", "error", err)
		}
	}
	seen := map[takenFolder]bool{}
	for _, f := range slices.Concat(earlier, p.taken) {
		if !seen[f] && !removeTakenAway(f) {
			kept = append(kept, f)
		}
		seen[f] = true
	}
	var err error
	if len(kept) == 0 {
		if err = os.Remove(p.layout.sweepTaken()); errors.Is(err, os.ErrNotExist) {
			err = nil
		}
	} else if data, marshalErr := json.Marshal(kept); marshalErr != nil {
		err = marshalErr
	} else if err = os.MkdirAll(p.layout.State(), 0o700); err == nil {
		err = writePrivate(p.layout.sweepTaken(), data)
	}
	if err != nil {
		slog.Warn("machine: could not record the folders taken away", "error", err)
	}
}
