package machine

// SAM tools for the chats of an own Mac (idea 01MAXAHEFM7GTP8V7VBYKQZ26A). A Mac's chats are user
// accounts on the machine's own network: there is no namespace to put a listener in. Each account
// gets a block of ports on the loopback interface instead, and the packet filter lets only that
// account's user connect to them:
//
//   - per account: an outgoing TCP packet on lo0 to a port of the block is refused unless its socket
//     belongs to the account's user (samToolsAnchor);
//   - for the whole range: an incoming one is refused unless root listens on that port, so a chat that
//     binds a port of another block receives nothing (filterRules).
//
// A socket the filter cannot attribute to a user is refused too. The listeners bind 127.0.0.1 only:
// nothing reaches them at ::1 or at the Mac's other addresses, and a squatter's listener there is
// never what a chat's agent calls, because its address names 127.0.0.1. The rules are loaded once
// when the service starts, for every account at once, so no chat ever has a listener before its rule
// (loadFilter). Root holds every port of a chat's block from before the chat's user runs anything
// until the chat is gone (portBlock); a listener borrows its port from that hold. Before a listener
// opens, and on a timer, GuardSamTools makes sure the rules are in force; when they are not, every
// chat's listener closes until they are (sam_tools_guard.go). Its test connections go to a port of
// its own, past the blocks, as two users that run nothing else, so no chat can stop or slow them.

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"os/user"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

const (
	// firstSamToolsPort starts the ports of the chats' SAM tools listeners: samToolsBlock per
	// account, for every number up to accountLimit (40000 to 47999 with 8 and 1000). The range lies
	// below the ephemeral ports macOS hands out (49152 and up) and clear of the defaults of common
	// development tools (Vite's 24678, MongoDB's 27017), which the filter would refuse to a chat.
	firstSamToolsPort = 40000
	// samToolsBlock is how many chats one workspace can have SAM tools for. A workspace's chats keep
	// their port while it exists, stopped ones too (sam_tools.go, otherChatPorts); staging had at
	// most 3 per workspace on 2026-12-28. One more gets no SAM tools, with a recorded reason.
	samToolsBlock = 8
	// samToolsSubAnchor holds the per-account rules, below filterAnchor. The packet filter goes into
	// it only for TCP on lo0 to the range, so no other traffic of the Mac passes 1000 rules.
	samToolsSubAnchor = "samtools"
	// samToolsProbePort is the guard's own port, just past the blocks; root holds it.
	samToolsProbePort = firstSamToolsPort + samToolsBlock*accountLimit
	// probeOwner may connect to samToolsProbePort and probeOutsider may not. Neither has an account
	// or runs anything but the guard's test connections, so no chat can signal them (the installer's
	// user is firstUserID+installerNumber, the one before).
	probeOwner    = firstUserID + accountLimit + 1
	probeOutsider = probeOwner + 1
	// samToolsGuardTimeout bounds one check of the rules, test connections included.
	samToolsGuardTimeout = 10 * time.Second
)

func samToolsAnchor() string { return filterAnchor + "/" + samToolsSubAnchor }

// samToolsRange is "first:last" of all blocks and the guard's port, as the packet filter writes a
// range of ports.
func samToolsRange() string {
	return fmt.Sprintf("%d:%d", firstSamToolsPort, samToolsProbePort)
}

// samToolsPortsOf is the block of the chat with this number.
func samToolsPortsOf(number int) []int {
	ports := make([]int, samToolsBlock)
	for i := range ports {
		ports[i] = firstSamToolsPort + samToolsBlock*number + i
	}
	return ports
}

// filterRules are the machine's packet filter rules: the anchor's own, and those of its sub-anchor.
func filterRules() (anchor, samTools string) {
	anchor = strings.Join([]string{
		// A cloud host's metadata service hands out that host's credentials to anything that asks.
		fmt.Sprintf("block return out quick from any to %s user %d >< %d", metadataNetwork, firstUserID-1, firstUserID+accountLimit+1),
		fmt.Sprintf("block return in quick on lo0 proto tcp from any to any port %s user != 0", samToolsRange()),
		fmt.Sprintf("anchor %q out on lo0 proto tcp from any to any port %s", samToolsSubAnchor, samToolsRange()),
	}, "\n") + "\n"
	var rules strings.Builder
	for number := range accountLimit {
		ports := samToolsPortsOf(number)
		fmt.Fprintf(&rules, "block return out quick on lo0 proto tcp from any to any port %d:%d user != %d\n",
			ports[0], ports[len(ports)-1], firstUserID+number)
	}
	fmt.Fprintf(&rules, "block return out quick on lo0 proto tcp from any to any port %d user != %d\n", samToolsProbePort, probeOwner)
	return anchor, rules.String()
}

// loadFilter puts the rules in place and turns the packet filter on. The sub-anchor goes first, so the
// anchor never sends traffic into it while it is empty.
func loadFilter(ctx context.Context) error {
	for _, id := range []int{probeOwner, probeOutsider} {
		if found, err := user.LookupId(strconv.Itoa(id)); err == nil {
			return fmt.Errorf("account %s of this Mac has user id %d, which SAM checks its packet filter with", found.Username, id)
		}
	}
	anchor, samTools := filterRules()
	for _, load := range [][2]string{{samToolsAnchor(), samTools}, {filterAnchor, anchor}} {
		cmd := exec.CommandContext(ctx, "/sbin/pfctl", "-a", load[0], "-f", "-")
		cmd.Stdin = strings.NewReader(load[1])
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("load the packet filter rules of %s: %w: %s", load[0], err, strings.TrimSpace(string(out)))
		}
	}
	return command(ctx, "/sbin/pfctl", "-E")
}

// Namespace: a slot on a Mac is a user account on the machine's own network. Its listeners are on the
// machine's loopback, and the account's number is what they belong to.
func (a accountLauncher) Namespace(_ context.Context, workspaceID string) (samtools.ContainerNamespace, error) {
	number, err := a.number(a.layout.SlotDir(workspaceID))
	if err != nil {
		return samtools.ContainerNamespace{}, err
	}
	return samtools.ContainerNamespace{ID: accountName(number)}, nil
}

func (a accountLauncher) SamToolsPorts(workspaceID string) ([]int, error) {
	number, err := a.number(a.layout.SlotDir(workspaceID))
	if err != nil {
		return nil, err
	}
	return samToolsPortsOf(number), nil
}

// samToolsBlockFree says whether nobody holds a port of the number's block, so root can take all of
// it once the number is a workspace's.
func samToolsBlockFree(number int) bool {
	for _, port := range samToolsPortsOf(number) {
		listener, err := net.Listen("tcp", loopbackPort(port))
		if err != nil {
			return false
		}
		_ = listener.Close()
	}
	return true
}

// SamToolsProbe is the port root holds for GuardSamTools.
func (accountLauncher) SamToolsProbe() int { return samToolsProbePort }

var errFilterMissing = errors.New("the packet filter rules that keep SAM tools to each chat are not in force")

// GuardSamTools says whether the rules are in force: the packet filter is on and both anchors hold
// their rules, and at the guard's port, which root holds (probe), the filter lets its owner connect
// and refuses another user. That test is what counts: it also fails when another rule set no longer
// reaches SAM's anchor or lets traffic pass before it. The first half proves the test itself works,
// so a test connection that fails for another reason does not pass for a refusal.
func (accountLauncher) GuardSamTools(ctx context.Context, probe int) error {
	ctx, cancel := context.WithTimeout(ctx, samToolsGuardTimeout)
	defer cancel()
	return guardFilter(ctx, probe, macFilter{})
}

// filterSystem is what guardFilter asks: pfctl's answers, and a test connection as a user.
type filterSystem interface {
	pfctl(ctx context.Context, args ...string) (string, error)
	connection(ctx context.Context, user, port int) (refused bool, err error)
}

type macFilter struct{}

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

func guardFilter(ctx context.Context, probe int, sys filterSystem) error {
	info, err := sys.pfctl(ctx, "-s", "info")
	if err != nil {
		return fmt.Errorf("%w: %v", errFilterMissing, err)
	}
	if !strings.Contains(info, "Status: Enabled") {
		return fmt.Errorf("%w: the packet filter is off", errFilterMissing)
	}
	rules, err := sys.pfctl(ctx, "-a", filterAnchor, "-s", "rules")
	if err != nil || strings.Count(rules, "port "+samToolsRange()) != 2 || !strings.Contains(rules, samToolsSubAnchor) {
		return fmt.Errorf("%w: the anchor %s lost its rules", errFilterMissing, filterAnchor)
	}
	rules, err = sys.pfctl(ctx, "-a", samToolsAnchor(), "-s", "rules")
	if count := strings.Count(rules, "block"); err != nil || count != accountLimit+1 {
		return fmt.Errorf("%w: %d of %d account rules in %s", errFilterMissing, count, accountLimit+1, samToolsAnchor())
	}
	if probe != samToolsProbePort {
		return fmt.Errorf("%w: the check's own port %d is not held", errFilterMissing, samToolsProbePort)
	}
	switch refused, err := sys.connection(ctx, probeOwner, probe); {
	case err != nil:
		return fmt.Errorf("%w: the check could not run: %v", errFilterMissing, err)
	case refused:
		return fmt.Errorf("%w: the check's own user could not reach port %d", errFilterMissing, probe)
	}
	switch refused, err := sys.connection(ctx, probeOutsider, probe); {
	case err != nil:
		return fmt.Errorf("%w: the check could not run: %v", errFilterMissing, err)
	case !refused:
		return fmt.Errorf("%w: another user reached port %d", errFilterMissing, probe)
	}
	return nil
}
