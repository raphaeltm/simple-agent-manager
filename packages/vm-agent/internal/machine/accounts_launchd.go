package machine

// What launchd keeps of a chat's user that the chat itself can make it keep: the jobs it turned off
// (`launchctl disable user/<uid>/<label>`, which needs no privilege). launchd writes them to its record of
// the user, which macOS does not let the service delete without Full Disk Access, so the clear turns them
// on again through launchd and the check asks launchd, not the file.
//
// launchd writes that record the moment a user turns a job off (seen on macOS 27.3), and the service
// can see whether it is there. Only a user with a record is asked about: launchctl's list is meant for
// people, and its wording differs between macOS versions (older ones print true and false), so a list
// SAM cannot read holds only the number of a chat that turned jobs off, never every number of a Mac.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const (
	// defaultLaunchdEnableLimit is how many turned-off jobs of one user the clear turns on again. Honest
	// use turns off a handful; more holds the number, with its own reason, instead of looping.
	defaultLaunchdEnableLimit = 256
	launchdEnableLimitEnv     = "SAM_ACCOUNT_CLEAR_LAUNCHD_LIMIT"
	maxLaunchdEnableLimit     = 10000
)

const (
	// defaultLaunchdListLimit bounds what SAM reads of launchd's list of a user's turned-off jobs: about
	// 20,000 entries of 48 bytes, which launchctl prints in about 0.2 s (1,000 took 0.01 s on macOS
	// 27.3). An honest record names a handful, but a chat can add entries without end, turned on or off,
	// about 100 a second, and every later check reads the whole list. A longer list holds the number.
	defaultLaunchdListLimit = 1 << 20
	launchdListLimitEnv     = "SAM_ACCOUNT_CLEAR_LAUNCHD_LIST_BYTES"
	minLaunchdListLimit     = 4 << 10
	maxLaunchdListLimit     = 64 << 20
)

var launchdListLimit = countSetting(launchdListLimitEnv, os.Getenv(launchdListLimitEnv), defaultLaunchdListLimit, minLaunchdListLimit, maxLaunchdListLimit)

// launchdList is what launchctl print-disabled prints for the user, at most launchdListLimit bytes of
// it; whole says it all fit. Tests replace it.
var launchdList = func(ctx context.Context, id string) (out string, whole bool, err error) {
	return limitedOutput(ctx, launchdListLimit, "/bin/launchctl", "print-disabled", "user/"+id)
}

// listTooLong: launchd's list of the user's turned-off jobs is longer than SAM reads.
type listTooLong struct{}

func (listTooLong) Error() string {
	return "launchd's list of the turned-off jobs is longer than SAM reads"
}

var launchdEnableLimit = countSetting(launchdEnableLimitEnv, os.Getenv(launchdEnableLimitEnv), defaultLaunchdEnableLimit, 1, maxLaunchdEnableLimit)

// countSetting reads a setting, and keeps the default for a value that is not a whole number between
// least and most.
func countSetting(name, value string, fallback, least, most int) int {
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed < least || parsed > most {
		slog.Warn("machine: ignoring an account clearing setting", "name", name, "value", value, "default", fallback)
		return fallback
	}
	return parsed
}

// What `launchctl print-disabled user/<uid>` prints, on macOS 27.3: a first empty line, then either the
// line for none, or a list with one line for each job, its label in quotes. hostOutput hands it on
// without the white space around it, so the heading comes without its tab. The label is the chat's
// text: a line that is not exactly one of these cannot be trusted, and the check cannot look.
const (
	turnedOffNone = "disabled services = (no disabled services)"
	turnedOffOpen = "disabled services = {"
	turnedOffEnd  = "\t}"
)

var (
	// Older macOS versions print true for a job turned off and false for one turned on again.
	turnedOffLine = regexp.MustCompile(`^\t\t"(.*)" => (enabled|disabled|true|false)$`)
	// plainLabel is a label SAM passes back to launchctl: what honest jobs use (reverse DNS, and @ as in
	// Homebrew's homebrew.mxcl.postgresql@16). One with a slash could name another domain's job, and is
	// left as it is (the check holds the number).
	plainLabel = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._@-]{0,254}$`)
)

// unreadableList is a list of launchd's that SAM could not read for a user launchd keeps a record of.
// Only the user's own labels make it so on a macOS whose wording SAM reads, so the check counts it as
// something the user left: its number is held, and the chat's deletion goes on once it is retired.
type unreadableList struct{ error }

func (u unreadableList) Unwrap() error { return u.error }

// turnedOff lists the jobs launchd keeps turned off for the user. A user launchd keeps no record of has none, and launchd is not asked. Where this
// macOS keeps no such records, launchd is always asked. asked says whether launchd was: then it made
// the user's domain (leaveNoDomain).
func turnedOff(ctx context.Context, id string) (off []string, asked bool, err error) {
	record, err := launchdRecord(id)
	if err != nil || record == noRecord {
		return nil, false, err
	}
	out, whole, err := launchdList(ctx, id)
	if err != nil {
		return nil, true, fmt.Errorf("could not ask launchd which jobs of user %s are turned off: %w", id, err)
	}
	if !whole {
		return nil, true, listTooLong{}
	}
	if off, err = parseTurnedOff(out); err != nil {
		err = fmt.Errorf("%w: as an administrator over ssh, list them with launchctl print-disabled user/%s and turn each on with launchctl enable user/%s/<label>", err, id, id)
		if record == recordSeen {
			err = unreadableList{err}
		}
		return nil, true, err
	}
	return off, true, nil
}

// leaveNoDomain takes the user's domain from launchd again. Asked about a user, or told to turn on a job of
// it, launchd makes the user's domain and starts a process of the user there (distnoted, which it starts
// again when it ends; seen on macOS 27.3). No chat runs as the user while it is cleared or checked, and
// the check would count launchd's process as the chat's.
func leaveNoDomain(ctx context.Context, id string) error {
	uid, err := strconv.Atoi(id)
	if err != nil {
		return err
	}
	stop, cancel := context.WithTimeout(context.WithoutCancel(ctx), bootoutTimeout)
	defer cancel()
	if err := bootOut(stop, uid); err != nil {
		return fmt.Errorf("could not take the launchd domain of user %s away again: %w", id, err)
	}
	return nil
}

const (
	noRecord    = iota
	recordSeen  // launchd keeps a record of the user
	recordsAway // this macOS keeps them elsewhere: launchd answers for each user
)

// launchdRecord says whether launchd keeps a record of the user's turned-off jobs, disabled.<uid>.plist in
// launchdRecords. It looks without following links; a record it cannot see is an error (the check could
// not look).
func launchdRecord(id string) (int, error) {
	folder, err := os.Lstat(launchdRecords)
	if errors.Is(err, fs.ErrNotExist) || (err == nil && !folder.IsDir()) {
		return recordsAway, nil
	}
	if err != nil {
		return noRecord, fmt.Errorf("could not look for launchd's record of user %s: %w", id, err)
	}
	_, err = os.Lstat(filepath.Join(launchdRecords, "disabled."+id+".plist"))
	if errors.Is(err, fs.ErrNotExist) {
		return noRecord, nil
	}
	if err != nil {
		return noRecord, fmt.Errorf("could not look for launchd's record of user %s: %w", id, err)
	}
	return recordSeen, nil
}

func parseTurnedOff(out string) (off []string, err error) {
	// Only the white space before the heading and after the end goes: each line between keeps its own.
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) == 1 && lines[0] == turnedOffNone {
		return nil, nil
	}
	if len(lines) < 2 || lines[0] != turnedOffOpen || lines[len(lines)-1] != turnedOffEnd {
		return nil, fmt.Errorf("launchd's list of the turned-off jobs is not as SAM reads it: %q", truncate(out))
	}
	for _, line := range lines[1 : len(lines)-1] {
		job := turnedOffLine.FindStringSubmatch(line)
		if job == nil {
			return nil, fmt.Errorf("launchd's list of the turned-off jobs has a line SAM cannot read: %q", truncate(line))
		}
		if job[2] == "disabled" || job[2] == "true" {
			off = append(off, job[1])
		}
	}
	return off, nil
}

// turnOnAgain turns on, through launchd, each job the user turned off, at most launchdEnableLimit of
// them; the check holds the number for what is left. It stops when the try runs out of time, and the
// next try goes on from launchd's list.
func turnOnAgain(ctx context.Context, id string) (err error) {
	off, asked, err := turnedOff(ctx, id)
	if asked {
		defer func() { err = errors.Join(err, leaveNoDomain(ctx, id)) }()
	}
	if errors.As(err, new(unreadableList)) || errors.As(err, new(listTooLong)) {
		return nil // nothing SAM can turn on; the check holds the number
	}
	if err != nil || len(off) > launchdEnableLimit {
		return err
	}
	for _, label := range off {
		if !plainLabel.MatchString(label) {
			continue
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := hostRun(ctx, "/bin/launchctl", "enable", "user/"+id+"/"+label); err != nil {
			return err
		}
	}
	return nil
}

// turnedOffLeft is what the check says of the user's turned-off jobs: held by launchd, or an error when
// it could not look.
func turnedOffLeft(ctx context.Context, name, id string) error {
	off, asked, err := turnedOff(ctx, id)
	if asked {
		if gone := leaveNoDomain(ctx, id); gone != nil {
			return errors.Join(err, gone) // the check could not look
		}
	}
	var unread unreadableList
	switch {
	case errors.As(err, new(listTooLong)):
		// launchd keeps every entry until the Mac restarts, also once its record is removed, and writes
		// them all back at the next change: turning jobs on does not shorten the list.
		return heldByLaunchd{fmt.Sprintf("%s left launchd a list of turned-off jobs longer than the %d bytes SAM reads (%s): as an administrator over ssh, remove %s and restart the Mac", name, launchdListLimit, launchdListLimitEnv, filepath.Join(launchdRecords, "disabled."+id+".plist"))}
	case errors.As(err, &unread):
		return heldByLaunchd{fmt.Sprintf("%s left launchd a list of turned-off jobs SAM cannot read (%v)", name, unread.error)}
	case err != nil:
		return err
	case len(off) > launchdEnableLimit:
		// Not "delete the record": launchd keeps the jobs turned off until the Mac restarts, and the
		// check, finding no record, would let the next chat have them. Turning them on clears this.
		return heldByLaunchd{fmt.Sprintf("%s turned off %d jobs in launchd, more than the %d SAM turns on again: as an administrator over ssh, list them with launchctl print-disabled user/%s and turn each on with launchctl enable user/%s/<label>", name, len(off), launchdEnableLimit, id, id)}
	case len(off) > 0:
		return heldByLaunchd{fmt.Sprintf("%s still has jobs turned off in launchd after SAM turned on those it could, such as %q: turn them on with launchctl enable user/%s/<label> as an administrator over ssh", name, truncate(off[0]), id)}
	}
	return nil
}

// heldByLaunchd is what the user left in launchd's record of it that SAM could not undo: a list SAM
// cannot read, a list longer than it reads, more jobs turned off than it turns on, or jobs still turned off after it turned on those it could.
// A chat can cause each on purpose, and SAM looks again at every try, so it keeps the number back
// until an administrator clears it and never retires it. The chat's deletion goes on (remove).
type heldByLaunchd struct{ what string }

func (h heldByLaunchd) Error() string { return h.what }

// onlyHeldByLaunchd says whether every error in err is held by launchd: then nothing else of the user
// is left and the chat may go, with its number kept back.
func onlyHeldByLaunchd(err error) bool {
	switch e := err.(type) {
	case nil:
		return false
	case heldByLaunchd:
		return true
	case interface{ Unwrap() []error }:
		all := e.Unwrap()
		for _, one := range all {
			if one != nil && !onlyHeldByLaunchd(one) {
				return false
			}
		}
		return len(all) > 0
	case interface{ Unwrap() error }:
		return onlyHeldByLaunchd(e.Unwrap())
	}
	return false
}

func truncate(text string) string {
	if len(text) > 200 {
		return text[:200] + "…"
	}
	return text
}

// limitedOutput runs a command and keeps at most limit bytes of what it prints; whole says it all fit.
// The command runs to its end, and what is over the limit is read and dropped.
func limitedOutput(ctx context.Context, limit int, name string, args ...string) (out string, whole bool, err error) {
	cmd := exec.CommandContext(ctx, name, args...)
	stdout, stderr := &cappedBuffer{limit: limit}, &cappedBuffer{limit: 4 << 10}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	if err := cmd.Run(); err != nil {
		var ended *exec.ExitError
		if errors.As(err, &ended) {
			return "", false, fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(stderr.buf.String()))
		}
		return "", false, fmt.Errorf("%s: %w", name, err)
	}
	return strings.TrimSpace(stdout.buf.String()), !stdout.over, nil
}

// cappedBuffer keeps the first limit bytes written to it, and notes that more came.
type cappedBuffer struct {
	buf   bytes.Buffer
	limit int
	over  bool
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	if room := c.limit - c.buf.Len(); len(p) > room {
		c.buf.Write(p[:max(room, 0)])
		c.over = true
	} else {
		c.buf.Write(p)
	}
	return len(p), nil
}
