package machine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"
)

// removeCronTable has the system's own tool remove a user's cron jobs. On a Mac whose service has no
// Full Disk Access, deleting the table is refused, while the tool may remove it. The tool runs whether a
// table is seen or not, since that look can be refused too; with no table it only says so. Its failure
// is logged, not a failed step: what it leaves, the check finds (leftovers), and decides on.
// It has its own short bound, so a tool that hangs leaves the clear's time to the steps and the check.
func removeCronTable(ctx context.Context, name string) {
	ctx, cancel := context.WithTimeout(ctx, cronToolTimeout)
	defer cancel()
	err := hostRun(ctx, "/usr/bin/crontab", "-u", name, "-r")
	if err == nil {
		return
	}
	_, lookErr := os.Lstat(filepath.Join(scheduleRoot, "tabs", name))
	if errors.Is(lookErr, os.ErrNotExist) {
		return // there was none
	}
	slog.Warn("machine: the system's tool did not remove the cron jobs of a user", "user", name, "error", err, "look", lookErr)
}

// cronToolTimeout bounds crontab's removal of a user's cron jobs (removeCronTable); atToolTimeout
// bounds atrm's removal of all a user's at jobs, atToolBatch names at a time (removeAtJobs).
const (
	cronToolTimeout = 10 * time.Second
	atToolTimeout   = 30 * time.Second
	atToolBatch     = 256
)

// runAs runs a tool of the Mac as a chat's user (its group has the user's ID), so that a tool that
// checks who asks, as atrm does, acts only on what is the user's. The error carries the tool's output.
var runAs = func(ctx context.Context, id int, tool string, args ...string) error {
	cmd := exec.CommandContext(ctx, tool, args...)
	cmd.Dir, cmd.Env = "/", []string{"PATH=/usr/bin:/bin"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(id), Gid: uint32(id)}}
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("%s: %w: %s", tool, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// atJobName matches the name at gives a job's file: its queue's letter, then the job's number and time
// in hex. Only such a name goes to atrm, which takes job numbers and these names.
var atJobName = regexp.MustCompile(`^[a-zA-Z=][0-9a-f]{13}$`)

// removeAtJobs has the system's own tool remove the jobs for at that the clear found as the user's, as
// removeCronTable does for cron: no tool removes one user's at jobs, but atrm removes a job by the
// name of its file. atrm runs as the user: it also takes a name as job number 0, and its check of who
// owns a job then keeps it off any job but the user's. Names go in batches of atToolBatch under one
// bound for all. What it leaves, the clear tries to delete next and the check finds.
func removeAtJobs(ctx context.Context, name string, id int, found []string) {
	var jobs []string
	for _, path := range found {
		if filepath.Dir(path) == filepath.Join(scheduleRoot, "jobs") && atJobName.MatchString(filepath.Base(path)) {
			jobs = append(jobs, filepath.Base(path))
		}
	}
	ctx, cancel := context.WithTimeout(ctx, atToolTimeout)
	defer cancel()
	for batch := range slices.Chunk(jobs, atToolBatch) {
		if ctx.Err() != nil {
			slog.Warn("machine: the system's tool ran out of time for the at jobs of a user", "user", name, "jobs", len(jobs))
			return
		}
		if err := runAs(ctx, id, "/usr/bin/atrm", batch...); err != nil {
			slog.Warn("machine: the system's tool did not remove the at jobs of a user", "user", name, "jobs", len(batch), "error", err)
		}
	}
}
