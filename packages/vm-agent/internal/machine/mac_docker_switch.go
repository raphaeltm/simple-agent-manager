package machine

// Docker of a Mac, switched on or off from the machine's page. SAM can only name one of two actions
// (toolUpdaters). It chooses no sizes: those that the owner did not choose here are the usual ones.

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

const (
	// The page uses the same names, and a passkey of the machine's lock signs them.
	dockerOnAction  = "docker-on"
	dockerOffAction = "docker-off"

	problemNotDownloaded = "not_downloaded"
	problemNotStarted    = "not_started"
	problemNotRemoved    = "not_removed"
)

var errDockerDownload = errors.New("fetch Docker")

// report says whether Docker is on. What could not be removed completely counts as on, so that the owner
// can try again from the page. It names no version and no update: SAM's own program brings this
// Docker up to date, and an earlier SAM would offer an update that does not exist here.
func (d macDocker) report() toolReport {
	report := toolReport{ID: "docker", Version: "unknown", Switch: "off"}
	if d.on() || exists(d.removing()) {
		report.Switch = "on"
	}
	return report
}

func switchMacDockerOn(_ hostTools, ctx context.Context, layout Layout) toolResult {
	d, result := macDocker{layout}, toolResult{Status: toolUpdated}
	err := d.locked(func() error {
		if d.on() { // meanwhile, by the command: what the owner chose there stays
			result.Status = toolCurrent
			return nil
		}
		return d.choose(ctx, dockerSettings{})
	})
	if err != nil {
		slog.Error("machine: Docker not switched on", "error", err)
		if errors.Is(err, errDockerDownload) {
			return failedUpdate(problemNotDownloaded)
		}
		return failedUpdate(problemNotStarted)
	}
	return result
}

func switchMacDockerOff(_ hostTools, ctx context.Context, layout Layout) toolResult {
	d := macDocker{layout}
	if !d.on() && !exists(d.root()) && !exists(d.removing()) {
		return toolResult{Status: toolCurrent}
	}
	if err := d.remove(ctx); err != nil {
		slog.Error("machine: Docker not removed", "error", err)
		return failedUpdate(problemNotRemoved)
	}
	return toolResult{Status: toolUpdated}
}

// updateHeld is locked for as long as an update runs on a Mac.
func (l Layout) updateHeld() string { return filepath.Join(l.State(), "tool-update.held") }

// startApart runs an update on a Mac, which has no systemd-run. It goes on when the service starts again,
// because launchd leaves alone what the service started (launchdService.Definition). The lock on the file goes with it
// and ends with it, however it ends. So there is no moment in which it runs and looks as if it did not.
func startApart(layout Layout, tool string) error {
	held, err := os.OpenFile(layout.updateHeld(), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer held.Close()
	if err := syscall.Flock(int(held.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return err
	}
	cmd := exec.Command(layout.Binary(), "machine", updateToolCommand, tool)
	cmd.Env = []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "HOME=/var/root", "LC_ALL=C"}
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr // the service's log
	cmd.ExtraFiles = []*os.File{held}             // updateHeldFile
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// updateHeldFile is where the update has that file. What it starts itself must not keep it open.
const updateHeldFile = 3

func runsApart(layout Layout) bool {
	held, err := os.OpenFile(layout.updateHeld(), os.O_RDWR, 0)
	if err != nil {
		return !errors.Is(err, os.ErrNotExist)
	}
	defer held.Close()
	return syscall.Flock(int(held.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil
}
