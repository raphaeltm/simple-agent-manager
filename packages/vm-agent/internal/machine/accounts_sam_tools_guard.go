package machine

// The check that the packet filter rules keeping SAM tools to each chat are in force (GuardSamTools),
// split from accounts_sam_tools.go.

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var errFilterMissing = errors.New("the packet filter rules that keep SAM tools to each chat are not in force")

// GuardSamTools says whether the rules are in force: the packet filter is on and both anchors hold
// their rules, and at the guard's port, which root holds (probe), the filter lets its owner connect
// and refuses another user. That test is what counts: it also fails when another rule set no longer
// reaches SAM's anchor or lets traffic pass before it. The first half proves the test itself works,
// so a test connection that fails for another reason does not pass for a refusal.
func (a accountLauncher) GuardSamTools(ctx context.Context, probe int) error {
	// Numbers are not given out or freed while the rules are read, so the two agree. The check's
	// time starts once it has the lock: a reload may hold it.
	numbering.Lock()
	defer numbering.Unlock()
	if err := samToolsRulesLoadedLocked(ctx, a.layout); err != nil {
		return fmt.Errorf("%w: %v", errFilterMissing, err)
	}
	if group := serviceGroup(); group != samToolsGroup {
		return fmt.Errorf("%w: SAM's service runs with group %d, not %d, so the rules would refuse its own listeners", errFilterMissing, group, samToolsGroup)
	}
	ctx, cancel := context.WithTimeout(ctx, samToolsGuardTimeout)
	defer cancel()
	numbers, err := givenOut(a.layout)
	if err != nil {
		return fmt.Errorf("%w: the workspaces of this Mac could not be listed: %v", errFilterMissing, err)
	}
	if err := guardFilter(ctx, probe, numbers, macFilterSystem); err != nil {
		// The next check loads the rules again first, so rules someone flushed come back.
		samToolsRulesErr = err
		return err
	}
	return nil
}

// filterSystem is what guardFilter asks: pfctl's answers, and a test connection as a user.
type filterSystem interface {
	pfctl(ctx context.Context, args ...string) (string, error)
	connection(ctx context.Context, user, port int) (refused bool, err error)
}

type macFilter struct{}

// macFilterSystem is what GuardSamTools asks; tests replace it.
var macFilterSystem filterSystem = macFilter{}

func (macFilter) pfctl(ctx context.Context, args ...string) (string, error) {
	return output(ctx, "/sbin/pfctl", args...)
}

// connection tries a connection to the port on 127.0.0.1 as user.
func (macFilter) connection(ctx context.Context, user, port int) (bool, error) {
	try := exec.CommandContext(ctx, "/usr/bin/nc", "-z", "-G", "2", "127.0.0.1", strconv.Itoa(port))
	try.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(user), Gid: uint32(user)}}
	try.WaitDelay = time.Second
	return refusal(try.Run())
}

// refusal reads nc's exit: 0 when it connected and 1 when it did not; anything else is the test
// failing, not an answer.
func refusal(err error) (refused bool, _ error) {
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 1 {
		return true, nil
	}
	return false, err
}

func guardFilter(ctx context.Context, probe int, numbers []int, sys filterSystem) error {
	info, err := sys.pfctl(ctx, "-s", "info")
	if err != nil {
		return fmt.Errorf("%w: %v", errFilterMissing, err)
	}
	if !strings.Contains(info, "Status: Enabled") {
		return fmt.Errorf("%w: the packet filter is off", errFilterMissing)
	}
	rules, err := sys.pfctl(ctx, "-a", filterAnchor, "-s", "rules")
	if err != nil || !strings.Contains(rules, fmt.Sprintf("anchor %q", samToolsSubAnchor)) || !strings.Contains(rules, "port "+samToolsRange()) {
		return fmt.Errorf("%w: the anchor %s lost its rules", errFilterMissing, filterAnchor)
	}
	// Each workspace's block, and the guard's port, has its two rules. A rule for a number freed
	// since only refuses more, and the next reload drops it.
	rules, err = sys.pfctl(ctx, "-a", samToolsAnchor(), "-s", "rules")
	if err != nil {
		return fmt.Errorf("%w: the rules of %s could not be read: %v", errFilterMissing, samToolsAnchor(), err)
	}
	for _, ports := range append(mapNumbers(numbers, blockPorts), probePorts()) {
		if portRules(rules, ports) != 3 {
			return fmt.Errorf("%w: %s lacks the rules of ports %s", errFilterMissing, samToolsAnchor(), ports)
		}
	}
	if probe < samToolsProbePort() || probe >= samToolsProbePort()+samToolsProbeCount {
		return fmt.Errorf("%w: none of the check's own ports %s is held", errFilterMissing, probePorts())
	}
	ownerTries, err := ownerReaches(ctx, probe, sys)
	if err != nil {
		return err
	}
	// When the owner needed more than one try, connections are being refused for some other reason
	// too, so one refused outsider proves less: then every one of several tries must be refused.
	outsiderTries := 1
	if ownerTries > 1 {
		outsiderTries = samToolsOutsiderTriesUnderLoad
	}
	for range outsiderTries {
		switch refused, err := sys.connection(ctx, probeOutsider, probe); {
		case err != nil:
			return fmt.Errorf("%w: the check could not run: %v", errFilterMissing, err)
		case !refused:
			return fmt.Errorf("%w: another user reached port %d", errFilterMissing, probe)
		}
	}
	return nil
}

// The owner's test connection only shows that the test can run: a refused outsider means nothing
// when every connection is refused. A refused owner connection means connections are refused more,
// never less, and under a heavy load of connections on loopback some of them are refused. So it is
// tried again, every samToolsOwnerRetryPause for up to samToolsOwnerRetryWindow, before the check
// fails and closes every chat's listeners; a filter that keeps refusing the owner still fails it.
// An outsider connection that is let through fails the check at once.
var (
	samToolsOwnerRetryWindow = 3 * time.Second
	samToolsOwnerRetryPause  = 100 * time.Millisecond
	// samToolsOutsiderTriesUnderLoad is how many outsider connections must all be refused when the
	// owner needed more than one try.
	samToolsOutsiderTriesUnderLoad = 3
)

// ownerReaches says whether the check's own user reaches the guard's port, and in how many tries,
// trying again while it is refused until samToolsOwnerRetryWindow or ctx ends. A test that could not
// run is not tried again.
func ownerReaches(ctx context.Context, probe int, sys filterSystem) (int, error) {
	started := time.Now()
	for tries := 1; ; tries++ {
		refused, err := sys.connection(ctx, probeOwner, probe)
		if err != nil {
			return tries, fmt.Errorf("%w: the check could not run: %v", errFilterMissing, err)
		}
		if !refused {
			return tries, nil
		}
		if time.Since(started)+samToolsOwnerRetryPause < samToolsOwnerRetryWindow {
			pause(ctx, samToolsOwnerRetryPause)
			if ctx.Err() == nil {
				continue
			}
		}
		return tries, fmt.Errorf("%w: the check's own user could not reach port %d (%d tries in %s)", errFilterMissing, probe, tries, time.Since(started).Round(time.Millisecond))
	}
}

func mapNumbers(numbers []int, f func(int) string) []string {
	out := make([]string, len(numbers))
	for i, number := range numbers {
		out[i] = f(number)
	}
	return out
}

// portRules counts the rules for a range of ports.
func portRules(rules, ports string) (count int) {
	for _, line := range strings.Split(rules, "\n") {
		if strings.Contains(line+" ", "port "+ports+" ") {
			count++
		}
	}
	return count
}
