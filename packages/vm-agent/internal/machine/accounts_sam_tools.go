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
// until the chat is gone (portBlock), so another chat cannot take one; a listener borrows its port
// from that hold. Before a listener opens, and on every check, guardFilter makes sure the rules are
// in force; when they are not, every chat's listener closes until they are (sam_tools_guard.go).

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"syscall"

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
	// filterProbeUser is the installer's user, which owns no block: the filter must refuse it.
	filterProbeUser = firstUserID + installerNumber
)

func samToolsAnchor() string { return filterAnchor + "/" + samToolsSubAnchor }

// samToolsRange is "first:last" of all blocks, as the packet filter writes a range of ports.
func samToolsRange() string {
	return fmt.Sprintf("%d:%d", firstSamToolsPort, firstSamToolsPort+samToolsBlock*accountLimit-1)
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
	return anchor, rules.String()
}

// loadFilter puts the rules in place and turns the packet filter on. The sub-anchor goes first, so the
// anchor never sends traffic into it while it is empty.
func loadFilter(ctx context.Context) error {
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

var errFilterMissing = errors.New("the packet filter rules that keep SAM tools to each chat are not in force")

// GuardSamTools says whether the rules are in force: the packet filter is on and both anchors hold
// their rules. With a probe (a port root holds), the filter must also let the user whose block it is
// connect and refuse a user
// that owns no block. That is the check that counts: it also fails when another rule set no longer
// reaches SAM's anchor, or lets traffic pass before it. The first half proves the check itself
// works, so a probe that cannot connect for another reason does not pass for a refusal.
func (accountLauncher) GuardSamTools(ctx context.Context, probe int) error {
	info, err := output(ctx, "/sbin/pfctl", "-s", "info")
	if err != nil {
		return fmt.Errorf("%w: %v", errFilterMissing, err)
	}
	if !strings.Contains(info, "Status: Enabled") {
		return fmt.Errorf("%w: the packet filter is off", errFilterMissing)
	}
	rules, err := output(ctx, "/sbin/pfctl", "-a", filterAnchor, "-s", "rules")
	if err != nil || !strings.Contains(rules, samToolsSubAnchor) {
		return fmt.Errorf("%w: the anchor %s lost its rules", errFilterMissing, filterAnchor)
	}
	rules, err = output(ctx, "/sbin/pfctl", "-a", samToolsAnchor(), "-s", "rules")
	if count := strings.Count(rules, "block"); err != nil || count != accountLimit {
		return fmt.Errorf("%w: %d of %d account rules in %s", errFilterMissing, count, accountLimit, samToolsAnchor())
	}
	if probe == 0 {
		return nil
	}
	owner := firstUserID + (probe-firstSamToolsPort)/samToolsBlock
	if !connects(ctx, owner, probe) {
		return fmt.Errorf("%w: the check could not reach port %d as its own user", errFilterMissing, probe)
	}
	if connects(ctx, filterProbeUser, probe) {
		return fmt.Errorf("%w: a user without a block reached port %d", errFilterMissing, probe)
	}
	return nil
}

// connects says whether user can open a connection to the port on 127.0.0.1. nc exits 0 only if
// it connected.
func connects(ctx context.Context, user, port int) bool {
	try := exec.CommandContext(ctx, "/usr/bin/nc", "-z", "-G", "2", "127.0.0.1", strconv.Itoa(port))
	try.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(user), Gid: uint32(user)}}
	return try.Run() == nil
}
