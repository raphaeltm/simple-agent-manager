package machine

// A chat can also leave files in a folder that someone else opened to everybody anywhere on the Mac,
// not only in the places every Mac has. So the walk of a release also goes through every folder open
// to everybody on the Mac's own disk that it does not walk anyway. They are listed by a walk of the
// whole disk (the inventory), at the lowest priority, which began after the release asked, once the
// chat's user had ended: a folder the chat could have used is then on it. One list serves every
// release waiting at the time. Only the Mac's data volume is walked, never another disk, a
// network share or a backup.

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const (
	// inventoryRetryPause is how long after a list that failed the next one may begin.
	inventoryRetryPause = 10 * time.Minute
)

// dataVolume is where the Mac's data volume is, with everything a user can write.
const dataVolume = "/System/Volumes/Data"

// inventoryRoot is the volume the open folders are listed on; tests replace it.
var inventoryRoot = dataVolume

// inventoryListed runs when a list has walked the volume, before it is kept; tests give their own.
var inventoryListed func()

type sweepInventory struct {
	mu      sync.Mutex
	began   time.Time // when the last list that ended began
	folders []string
	running chan struct{} // closed when the list under way ends
	failed  error
	failAt  time.Time
}

// newerThan returns the folders open to everybody, from a list that began after since. When the last
// list is older it begins one, unless one is under way or the last failed a short time ago, and waits
// for it as long as ctx lets it.
func (i *sweepInventory) newerThan(ctx context.Context, since time.Time, walked []string) ([]string, error) {
	i.mu.Lock()
	if i.began.After(since) {
		folders := i.folders
		i.mu.Unlock()
		return folders, nil
	}
	running := i.running
	if running == nil {
		if i.failed != nil && time.Since(i.failAt) < inventoryRetryPause {
			err := i.failed
			i.mu.Unlock()
			return nil, fmt.Errorf("could not list the folders open to everybody, and tries again after %s: %w", i.failAt.Add(inventoryRetryPause).UTC().Format(time.RFC3339), err)
		}
		running = make(chan struct{})
		i.running = running
		go i.list(running, walked)
	}
	i.mu.Unlock()
	select {
	case <-running:
		return i.newerThan(ctx, since, walked)
	case <-ctx.Done():
		return nil, sweepPending{what: "the folders open to everybody are being listed", progress: true}
	}
}

func (i *sweepInventory) list(done chan struct{}, walked []string) {
	defer close(done)
	_ = throttleThisThread()
	began := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), inventoryTimeout)
	defer cancel()
	skip := map[inodeKey]bool{}
	for _, path := range walked {
		var st unix.Stat_t
		if unix.Lstat(path, &st) == nil {
			skip[keyOf(&st)] = true
		}
	}
	var folders []string
	walk := newSweepWalk(sweepUsers{})
	walk.skip, walk.protected = skippedBySweep(), protectedFromSweep
	walk.collect = func(path string, st *unix.Stat_t) bool {
		if skip[keyOf(st)] {
			return true // walked anyway
		}
		if st.Mode&0o002 != 0 {
			folders = append(folders, path)
			return true // what is below it, the walk of a release goes through
		}
		return false
	}
	var volume unix.Stat_t
	err := unix.Lstat(inventoryRoot, &volume)
	if err == nil && volume.Mode&unix.S_IFMT != unix.S_IFDIR {
		err = fmt.Errorf("%s is not a folder", inventoryRoot)
	}
	if err == nil {
		err = walk.root(ctx, inventoryRoot) // a missing volume lists nothing, so it is checked above
	}
	if err == nil && len(walk.blind) > 0 {
		err = fmt.Errorf("could not look into %d folders, such as %s", len(walk.blind), walk.blind[0])
	}
	if err == nil && walk.missed > 0 {
		// An entry that kept changing while its folder was listed is not on the list, so say how many
		slog.Warn("machine: the list of folders open to everybody left out entries that kept changing while it was made",
			"missed", walk.missed, "folders", len(folders))
	}
	if inventoryListed != nil {
		inventoryListed()
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	i.running = nil
	if err != nil {
		i.failed, i.failAt = err, time.Now()
		return
	}
	i.began, i.folders, i.failed = began, folders, nil
}
