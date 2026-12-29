package machine

// What launchd keeps of a chat's user that the chat itself can make it keep: the jobs it turned off
// (`launchctl disable user/<uid>/<label>`, which needs no privilege). launchd writes them to its record of
// the user, which macOS does not let the service delete without Full Disk Access, so the clear turns them
// on again through launchd and the check asks launchd, not the file.

import (
	"context"
	"fmt"
	"log/slog"
	"os"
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
	turnedOffLine = regexp.MustCompile(`^\t\t"(.*)" => (enabled|disabled)$`)
	// plainLabel is a label SAM passes back to launchctl: what honest jobs use (reverse DNS). One with a
	// slash could name another domain's job, and is left as it is (the check holds the number).
	plainLabel = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$`)
)

// turnedOff lists the jobs launchd keeps turned off for the user.
func turnedOff(ctx context.Context, id string) ([]string, error) {
	out, err := hostOutput(ctx, "/bin/launchctl", "print-disabled", "user/"+id)
	if err != nil {
		return nil, fmt.Errorf("could not ask launchd which jobs of user %s are turned off: %w", id, err)
	}
	return parseTurnedOff(out)
}

func parseTurnedOff(out string) ([]string, error) {
	// Only the white space before the heading and after the end goes: each line between keeps its own.
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) == 1 && lines[0] == turnedOffNone {
		return nil, nil
	}
	if len(lines) < 2 || lines[0] != turnedOffOpen || lines[len(lines)-1] != turnedOffEnd {
		return nil, fmt.Errorf("launchd's list of the turned-off jobs is not as SAM reads it: %q", truncate(out))
	}
	var off []string
	for _, line := range lines[1 : len(lines)-1] {
		job := turnedOffLine.FindStringSubmatch(line)
		if job == nil {
			return nil, fmt.Errorf("launchd's list of the turned-off jobs has a line SAM cannot read: %q", truncate(line))
		}
		if job[2] == "disabled" {
			off = append(off, job[1])
		}
	}
	return off, nil
}

// turnOnAgain turns on, through launchd, each job the user turned off, at most launchdEnableLimit of
// them; the check holds the number for what is left. It stops when the try runs out of time, and the
// next try goes on from launchd's list.
func turnOnAgain(ctx context.Context, id string) error {
	off, err := turnedOff(ctx, id)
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

// turnedOffLeft is what the check says of the user's turned-off jobs: a leftover, or an error when it
// could not look.
func turnedOffLeft(ctx context.Context, name, id string) error {
	off, err := turnedOff(ctx, id)
	switch {
	case err != nil:
		return err
	case len(off) > launchdEnableLimit:
		return leftover{fmt.Sprintf("%s turned off %d jobs in launchd, more than the %d SAM turns on again: remove /private/var/db/com.apple.xpc.launchd/disabled.%s.plist as an administrator over ssh", name, len(off), launchdEnableLimit, id)}
	case len(off) > 0:
		return leftover{fmt.Sprintf("%s still has jobs turned off in launchd, such as %q: turn them on with launchctl enable as an administrator over ssh", name, off[0])}
	}
	return nil
}

func truncate(text string) string {
	if len(text) > 200 {
		return text[:200] + "…"
	}
	return text
}
