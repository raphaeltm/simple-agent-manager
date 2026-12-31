package machine

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

const (
	// A new version has this long to reach SAM, which the version before it had just done.
	trialPeriod = 5 * time.Minute
	// It has ended this often by itself: it will not get there.
	trialStarts = 10
	// SAM may only have been away at that moment, so a version is tried again, but not all the time:
	// workspaces cannot be reached while it fails.
	trialPause = 6 * time.Hour
)

// trial is about the last update of this machine's agent, until the new version has reached SAM.
type trial struct {
	Version string `json:"version"`
	Starts  int    `json:"starts"`
	// FailedAt is set when an update was refused or the previous version was put back.
	FailedAt time.Time `json:"failedAt,omitzero"`
}

func (l Layout) trialFile() string      { return filepath.Join(l.State(), "update.json") }
func (l Layout) previousBinary() string { return l.Binary() + ".previous" }

func (l Layout) loadTrial() (t trial) {
	if err := readJSON(l.trialFile(), &t); err != nil && !errors.Is(err, os.ErrNotExist) {
		slog.Error("machine: record of the last update unreadable", "error", err)
	}
	return t
}

// failedLately reports whether this version failed or was refused a short while ago.
func (l Layout) failedLately(version string) bool {
	t := l.loadTrial()
	return t.Version == version && time.Since(t.FailedAt) < trialPause
}

// replaceBinary puts a new version in place and keeps the one that runs now. The installed program
// changes only under the lock a signing at a chat's start holds (hardenInstalled), so that signing
// cannot put back a version this replaced.
func (l Layout) replaceBinary(next, version string) error {
	hardening.Lock()
	defer hardening.Unlock()
	if err := nativeExecutableLabel(context.Background(), next, l.Binary()); err != nil {
		// Like a lock-preservation refusal, count this version as tried rather
		// than downloading it at every renewal until the owner repairs the host.
		return errors.Join(err, writeJSONFile(l.trialFile(), trial{Version: version, FailedAt: time.Now().UTC()}))
	}
	if _, err := os.Lstat(l.Binary()); err == nil {
		if err := nativeExecutableLabel(context.Background(), l.Binary(), l.Binary()); err != nil {
			return errors.Join(err, writeJSONFile(l.trialFile(), trial{Version: version, FailedAt: time.Now().UTC()}))
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.Remove(l.previousBinary()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.Link(l.Binary(), l.previousBinary()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := writeJSONFile(l.trialFile(), trial{Version: version}); err != nil {
		return err
	}
	return os.Rename(next, l.Binary())
}

// beginTrial runs at each start. If this version is new here, it counts the start and arranges that
// the version before it comes back when this one cannot reach SAM; undo then hears of it. It returns
// errUpdated when that version is back already and only has to be started.
func (l Layout) beginTrial(ctx context.Context, period time.Duration, undo func(error)) error {
	t := l.loadTrial()
	if t.Version != sysinfo.Version || !t.FailedAt.IsZero() {
		return nil
	}
	t.Starts++
	if err := writeJSONFile(l.trialFile(), t); err != nil { // a full disk, and cleaning up needs this service
		slog.Error("machine: start of a new version not counted", "error", err)
	}
	if t.Starts > trialStarts {
		if err := l.undoUpdate("it keeps ending"); errors.Is(err, errUpdated) {
			return err
		}
	}
	go func() {
		pause(ctx, period)
		if ctx.Err() == nil && l.loadTrial().Version == sysinfo.Version {
			if err := l.undoUpdate("it does not reach SAM"); errors.Is(err, errUpdated) {
				undo(err)
			}
		}
	}()
	return nil
}

// undoUpdate returns errUpdated once the version before this one is back.
func (l Layout) undoUpdate(why string) error {
	// Not while `machine chat-docker on` or an update looks at the versions here, in this order as in update.
	return l.changeLock(func() error { return l.bringBackPrevious(why) })
}

func (l Layout) bringBackPrevious(why string) error {
	hardening.Lock()
	defer hardening.Unlock()
	if exists(l.previousBinary()) {
		if err := keepsChatDocker(context.Background(), l.previousBinary()); err != nil {
			slog.Error("machine: the version before this one cannot come back, this one goes on", "error", err)
			return err
		}
	}
	if err := nativeExecutableLabel(context.Background(), l.previousBinary(), l.Binary()); err != nil {
		// Keep the pre-repair rollback behavior if policy tools or a legacy
		// path cannot be repaired. The repair itself still refuses unsafe writes.
		slog.Error("machine: previous executable label not repaired; attempting the original rollback", "path", l.previousBinary(), "error", err)
	}
	slog.Error("machine: the update did not work, the version before it comes back", "version", sysinfo.Version, "why", why)
	if err := os.Rename(l.previousBinary(), l.Binary()); err != nil {
		slog.Error("machine: there is no version to go back to, this one goes on", "error", err)
		return err
	}
	return errors.Join(errUpdated, writeJSONFile(l.trialFile(), trial{Version: sysinfo.Version, FailedAt: time.Now().UTC()}))
}

// passTrial keeps this version for good. SAM has told it which version to run.
func (l Layout) passTrial() {
	if t := l.loadTrial(); t.Version != sysinfo.Version {
		return
	}
	for _, file := range []string{l.trialFile(), l.previousBinary()} {
		if err := os.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
			slog.Error("machine: update not completed", "error", err)
		}
	}
}
