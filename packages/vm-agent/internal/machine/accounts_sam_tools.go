package machine

// SAM tools for the chats of an own Mac (idea 01MAXAHEFM7GTP8V7VBYKQZ26A). A Mac's chats are user
// accounts on the machine's own network: there is no namespace to put a listener in. Each account
// gets a block of ports on the loopback interface instead, and the packet filter lets only that
// account's user connect to them:
//
//   - an outgoing TCP packet on lo0 to a port of the block is refused unless its socket belongs to
//     the account's user;
//   - an incoming one is refused unless root listens on that port with SAM's reserved group
//     (samToolsGroup), so a chat that binds a port of another block receives nothing. SAM's
//     listeners carry that group and the filter requires it; nothing an account runs has it.
//
// Only the blocks of numbers a workspace has get rules (filterRules), so a program of the Mac's owner
// on another port of the range is left alone.
//
// A socket the filter cannot attribute to a user is refused too. The listeners bind 127.0.0.1 only:
// nothing reaches them at ::1 or at the Mac's other addresses, and a squatter's listener there is
// never what a chat's agent calls, because its address names 127.0.0.1. The rules are loaded when the
// service starts and again whenever a number is given out or freed, before the new account runs
// anything, so no chat ever has a listener before its rule (loadFilter, reloadSamToolsRules).
// Root holds every port of a chat's block from before the chat's user runs anything until the chat
// is gone (portBlock); a listener borrows its port from that hold. Before a listener opens, and on a
// timer, GuardSamTools makes sure the rules are in force; when they are not, every
// chat's listener closes until they are (sam_tools_guard.go). Its test connections go to a port of
// its own, past the blocks, as two users that run nothing else, so no chat can stop or slow them.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net"
	"os/exec"
	"os/user"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

const (
	// samToolsBlock is how many chats one workspace can have SAM tools for. A workspace's chats keep
	// their port while it exists, stopped ones too (sam_tools.go, otherChatPorts); staging had at
	// most 3 per workspace on 2026-12-28. One more gets no SAM tools, with a recorded reason.
	samToolsBlock = 8
	// samToolsSubAnchor holds the per-account rules, below filterAnchor. The packet filter goes into
	// it only for TCP on lo0 to the range, so no other traffic of the Mac passes up to 2000 rules.
	samToolsSubAnchor = "samtools"
	// samToolsProbeCount is how many ports the guard has, from samToolsProbePort; root holds them and
	// the guard tests at any one of them, so one taken port does not stop it.
	samToolsProbeCount = 8
	// probeOwner may connect to the guard's ports and probeOutsider may not. Neither has an account
	// or runs anything but the guard's test connections, so no chat can signal them. They come after
	// the last of SAM's own users, Docker's (firstUserID+dockerNumber), so no account SAM makes has
	// their ids.
	probeOwner    = firstUserID + dockerNumber + 1
	probeOutsider = probeOwner + 1
	// samToolsGroup is the machine service's effective group on a Mac, so every socket it opens,
	// the listeners' included, has it, and the filter requires it. Only root can give a process or a
	// file a group it is not in, no group of the Mac may have this id (reloadSamToolsRulesLocked),
	// and processes the service starts as an account have that account's group alone (as).
	samToolsGroup = probeOutsider + 1
	// samToolsGuardTimeout bounds one check of the rules, test connections included.
	samToolsGuardTimeout = 10 * time.Second
)

// firstSamToolsPort starts the ports of the chats' SAM tools listeners: samToolsBlock per account,
// for every number up to accountLimit (40000 to 47999 with 8 and 1000). The range lies below the
// ephemeral ports macOS hands out (49152 and up) and clear of the defaults of common development
// tools (Vite's 24678, MongoDB's 27017), which the filter would refuse to a chat. It is a variable
// only so tests on Linux can move it out of Linux's ephemeral ports (machine_test.go, TestMain).
var firstSamToolsPort = defaultFirstSamToolsPort

const defaultFirstSamToolsPort = 40000

// samToolsProbePort starts the guard's own ports, just past the blocks.
func samToolsProbePort() int { return firstSamToolsPort + samToolsBlock*accountLimit }

func samToolsAnchor() string { return filterAnchor + "/" + samToolsSubAnchor }

// samToolsRange is "first:last" of all blocks and the guard's port, as the packet filter writes a
// range of ports.
func samToolsRange() string {
	return fmt.Sprintf("%d:%d", firstSamToolsPort, samToolsProbePort()+samToolsProbeCount-1)
}

// samToolsPortsOf is the block of the chat with this number.
func samToolsPortsOf(number int) []int {
	ports := make([]int, samToolsBlock)
	for i := range ports {
		ports[i] = firstSamToolsPort + samToolsBlock*number + i
	}
	return ports
}

// filterRules are the machine's packet filter rules: the anchor's own, and those of its sub-anchor
// for the workspace numbers given out (numbers) and the guard's port.
func filterRules(numbers []int) (anchor, samTools string) {
	anchor = strings.Join([]string{
		// A cloud host's metadata service hands out that host's credentials to anything that asks.
		fmt.Sprintf("block return out quick from any to %s user %d >< %d", metadataNetwork, firstUserID-1, firstUserID+dockerNumber+1),
		fmt.Sprintf("anchor %q on lo0 proto tcp from any to any port %s", samToolsSubAnchor, samToolsRange()),
	}, "\n") + "\n"
	var rules strings.Builder
	keep := func(ports string, owner int) {
		fmt.Fprintf(&rules, "block return in quick on lo0 proto tcp from any to any port %s user != 0\n", ports)
		fmt.Fprintf(&rules, "block return in quick on lo0 proto tcp from any to any port %s group != %d\n", ports, samToolsGroup)
		fmt.Fprintf(&rules, "block return out quick on lo0 proto tcp from any to any port %s user != %d\n", ports, owner)
	}
	for _, number := range numbers {
		keep(blockPorts(number), firstUserID+number)
	}
	keep(probePorts(), probeOwner)
	return anchor, rules.String()
}

// blockPorts is the number's block as the packet filter writes a range of ports.
func blockPorts(number int) string {
	ports := samToolsPortsOf(number)
	return fmt.Sprintf("%d:%d", ports[0], ports[len(ports)-1])
}

// loadPF replaces an anchor's rules. Tests replace it.
var loadPF = func(ctx context.Context, anchor, rules string) error {
	cmd := exec.CommandContext(ctx, "/sbin/pfctl", "-a", anchor, "-f", "-")
	cmd.Stdin = strings.NewReader(rules)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("load the packet filter rules of %s: %w: %s", anchor, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// samToolsRulesErr is why the account rules are not in place, or nil once they are. numbering guards
// it. The guard reports it, so the Mac's owner sees what to change.
var samToolsRulesErr error

// lookupUserID and lookupGroupID find an account or a group of the Mac by its id; tests replace them.
var (
	lookupUserID  = user.LookupId
	lookupGroupID = user.LookupGroupId
)

// useSamToolsGroup makes samToolsGroup the service's effective group, and serviceGroup reads it;
// tests replace both. On macOS a new file takes the group of its folder, not this one.
var (
	useSamToolsGroup = func() error { return syscall.Setegid(samToolsGroup) }
	serviceGroup     = syscall.Getegid
)

// samToolsRulesTimeout bounds loading the account rules.
const samToolsRulesTimeout = 10 * time.Second

// loadFilter puts the rules in place and turns the packet filter on. Without the anchor's own rules
// the service does not start: they keep the metadata service from the chats. Account rules that
// cannot be loaded only keep SAM tools off, with the reason recorded at every check (GuardSamTools).
// The sub-anchor goes first, so the anchor never sends traffic into it while it is empty.
func loadFilter(ctx context.Context, layout Layout) error {
	// Before any listener opens: their sockets take the group when they are made.
	if err := useSamToolsGroup(); err != nil {
		return fmt.Errorf("take group %d for SAM tools listeners: %w", samToolsGroup, err)
	}
	numbering.Lock()
	defer numbering.Unlock()
	if err := loadAnchorsLocked(ctx, layout); err != nil {
		return err
	}
	return command(ctx, "/sbin/pfctl", "-E")
}

// loadAnchorsLocked loads the account rules, then the anchor's own rules. The caller holds numbering.
func loadAnchorsLocked(ctx context.Context, layout Layout) error {
	reloadSamToolsRulesLocked(ctx, layout)
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), samToolsRulesTimeout)
	defer cancel()
	anchor, _ := filterRules(nil)
	return loadPF(ctx, filterAnchor, anchor)
}

// reloadSamToolsRules puts the rules for the numbers given out now in place. It runs after a number
// is freed; claim does it before a new number's account runs anything.
func (a accountLauncher) ReloadSamToolsRules(ctx context.Context) {
	numbering.Lock()
	defer numbering.Unlock()
	reloadSamToolsRulesLocked(ctx, a.layout)
}

func reloadSamToolsRulesLocked(ctx context.Context, layout Layout) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), samToolsRulesTimeout)
	defer cancel()
	samToolsRulesErr = func() error {
		for _, id := range []int{probeOwner, probeOutsider} {
			found, err := lookupUserID(strconv.Itoa(id))
			if err == nil {
				return fmt.Errorf("account %q of this Mac has user id %d, which SAM keeps for checking its packet filter: give that account another user id, then restart SAM's service on this Mac", found.Username, id)
			}
			// Only a clear "no such account" lets the rules load; a lookup that failed checked nothing.
			if !errors.As(err, new(user.UnknownUserIdError)) {
				return fmt.Errorf("could not check that no account of this Mac has user id %d: %w", id, err)
			}
		}
		found, err := lookupGroupID(strconv.Itoa(samToolsGroup))
		if err != nil && !errors.As(err, new(user.UnknownGroupIdError)) {
			return fmt.Errorf("could not check that no group of this Mac has group id %d: %w", samToolsGroup, err)
		}
		if err == nil {
			return fmt.Errorf("group %q of this Mac has group id %d, which SAM keeps for its SAM tools listeners: give that group another group id, then restart SAM's service on this Mac", found.Name, samToolsGroup)
		}
		numbers, err := givenOut(layout)
		if err != nil {
			return fmt.Errorf("the workspaces of this Mac could not be listed: %w", err)
		}
		_, rules := filterRules(numbers)
		return loadPF(ctx, samToolsAnchor(), rules)
	}()
	if samToolsRulesErr != nil {
		slog.Error("machine: SAM tools packet filter rules not loaded; SAM tools are off on this Mac", "error", samToolsRulesErr)
	}
}

// samToolsRulesLoadedLocked returns why the account rules are not in place, loading both anchors
// again first if the last load or check failed: its cause may be gone (a pfctl that failed once, an
// account given another user id, rules someone flushed). It does not turn the packet filter back on:
// whoever turned it off decides that. The caller holds numbering.
func samToolsRulesLoadedLocked(ctx context.Context, layout Layout) error {
	if samToolsRulesErr != nil {
		if err := loadAnchorsLocked(ctx, layout); err != nil {
			slog.Error("machine: packet filter anchor not loaded; SAM tools are off on this Mac", "error", err)
		}
	}
	return samToolsRulesErr
}

// givenOut lists the numbers that workspaces have, from the links to their folders. The caller holds
// numbering.
func givenOut(layout Layout) ([]int, error) {
	taken, err := (accountLauncher{layout}).taken()
	if err != nil {
		return nil, err
	}
	return slices.Sorted(maps.Keys(taken)), nil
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

// freeNumber is the lowest number that is neither taken, nor somebody else's, nor unavailable (Docker
// may still hold what its last chat left), or -1. A number whose
// block another program listens on comes last: its workspace would have fewer SAM tools ports, but
// one program must not stop every new workspace either.
func freeNumber(taken map[int]bool, unavailable func(int) bool) int {
	squatted := -1
	for candidate := range accountLimit {
		if taken[candidate] || foreign(candidate) || unavailable(candidate) {
			continue
		}
		if samToolsBlockFree(candidate) {
			return candidate
		}
		if squatted < 0 {
			squatted = candidate
		}
	}
	if squatted >= 0 {
		slog.Warn("machine: every free number has SAM tools ports another program listens on; giving one out anyway", "number", squatted)
	}
	return squatted
}

// samToolsBlockFree says whether nobody holds a port of the number's block, so root can take all of
// it once the number is a workspace's.
func samToolsBlockFree(number int) bool {
	for _, port := range samToolsPortsOf(number) {
		// Another failure is the service's own (no file descriptors left, say): holding the block
		// records it.
		// The block's rules cover both loopback addresses, so a program on either keeps the number.
		for _, address := range []net.IP{net.IPv4(127, 0, 0, 1), net.IPv6loopback} {
			if portHeld(address, port) {
				return false
			}
		}
	}
	return true
}

// portHeld says whether a program has bound the TCP port on the address. The probe binds without
// listening, so nobody can connect to it: the block's rules are loaded only once the number is
// claimed, and a listening probe would complete the handshake of whoever connects in that moment.
func portHeld(address net.IP, port int) bool {
	fd, err := bindProbe(address, port)
	if fd >= 0 {
		if whileProbing != nil {
			whileProbing(port)
		}
		_ = syscall.Close(fd)
	}
	return errors.Is(err, syscall.EADDRINUSE)
}

// whileProbing, set only by tests, runs while portHeld's probe socket is bound.
var whileProbing func(port int)

// bindProbe binds a TCP socket to the address and port with the options holdPort's net.Listen uses
// (SO_REUSEADDR), but never listens. It returns the socket, or -1, and the bind error. So it answers
// what matters, whether root can hold the port: a port whose last connections are in TIME_WAIT is
// free, as for holdPort. macOS also lets it bind next to a program on the port's wildcard address;
// so does holdPort, and the more specific 127.0.0.1 is then what connections to it reach.
func bindProbe(address net.IP, port int) (int, error) {
	family, sockaddr := syscall.AF_INET6, syscall.Sockaddr(nil)
	if v4 := address.To4(); v4 != nil {
		s := &syscall.SockaddrInet4{Port: port}
		copy(s.Addr[:], v4)
		family, sockaddr = syscall.AF_INET, s
	} else {
		s := &syscall.SockaddrInet6{Port: port}
		copy(s.Addr[:], address.To16())
		sockaddr = s
	}
	syscall.ForkLock.RLock() // no child started meanwhile inherits the socket
	fd, err := syscall.Socket(family, syscall.SOCK_STREAM, syscall.IPPROTO_TCP)
	if err == nil {
		syscall.CloseOnExec(fd)
	}
	syscall.ForkLock.RUnlock()
	if err != nil {
		// The service's own failure (no file descriptors left, say): holding the block records it.
		return -1, err
	}
	if err := syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_REUSEADDR, 1); err != nil {
		return fd, err
	}
	if family == syscall.AF_INET6 {
		// Only the IPv6 address, as net.Listen on ::1 does.
		if err := syscall.SetsockoptInt(fd, syscall.IPPROTO_IPV6, syscall.IPV6_V6ONLY, 1); err != nil {
			return fd, err
		}
	}
	return fd, syscall.Bind(fd, sockaddr)
}

// SamToolsNeedsStandIn: the listeners share the Mac's loopback with every account.
func (accountLauncher) SamToolsNeedsStandIn() bool { return true }

// SamToolsProbes are the ports root holds for GuardSamTools.
func (accountLauncher) SamToolsProbes() []int {
	ports := make([]int, samToolsProbeCount)
	for i := range ports {
		ports[i] = samToolsProbePort() + i
	}
	return ports
}

// probePorts are the guard's ports as the packet filter writes a range.
func probePorts() string {
	return fmt.Sprintf("%d:%d", samToolsProbePort(), samToolsProbePort()+samToolsProbeCount-1)
}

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
	if err := ownerReaches(ctx, probe, sys); err != nil {
		return err
	}
	switch refused, err := sys.connection(ctx, probeOutsider, probe); {
	case err != nil:
		return fmt.Errorf("%w: the check could not run: %v", errFilterMissing, err)
	case !refused:
		return fmt.Errorf("%w: another user reached port %d", errFilterMissing, probe)
	}
	return nil
}

// The owner's test connection only shows that the test can run: a refused outsider means nothing
// when every connection is refused. A refused owner connection is the filter refusing more, never
// less, and under a heavy load of connections on loopback the filter refuses some of them. So it is
// tried again, for up to samToolsOwnerRetryWindow, before the check fails and closes every chat's
// listeners; a filter that keeps refusing the owner still fails it. The outsider's connection is not
// tried again: one that is let through fails the check at once.
var (
	samToolsOwnerRetryWindow = 3 * time.Second
	samToolsOwnerRetryPause  = 100 * time.Millisecond
)

// ownerReaches says whether the check's own user reaches the guard's port, trying again while it is
// refused until samToolsOwnerRetryWindow or ctx ends. A test that could not run is not tried again.
func ownerReaches(ctx context.Context, probe int, sys filterSystem) error {
	started := time.Now()
	for tries := 1; ; tries++ {
		refused, err := sys.connection(ctx, probeOwner, probe)
		if err != nil {
			return fmt.Errorf("%w: the check could not run: %v", errFilterMissing, err)
		}
		if !refused {
			return nil
		}
		if time.Since(started)+samToolsOwnerRetryPause < samToolsOwnerRetryWindow {
			pause(ctx, samToolsOwnerRetryPause)
		}
		if time.Since(started) >= samToolsOwnerRetryWindow || ctx.Err() != nil {
			return fmt.Errorf("%w: the check's own user could not reach port %d (%d tries in %s)", errFilterMissing, probe, tries, time.Since(started).Round(time.Millisecond))
		}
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
