package machine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// The tests load packet filter rules into this record instead of pfctl, once for the whole package,
// so no test swaps the loader while another's goroutines may use it.
var pfLoaded = struct {
	sync.Mutex
	rules map[string]string
}{rules: map[string]string{}}

func init() {
	if runtime.GOOS == "darwin" && os.Geteuid() == 0 {
		return // a live test on a real Mac, which is about the real packet filter
	}
	// Linux hands out 32768 to 60999 for outgoing connections, so the Mac default would share ports
	// with whatever else runs on the test machine, TIME_WAIT sockets of these tests included. The
	// block arithmetic is the same at any base; the rule text at the default is checked in
	// TestThePacketFilterRulesKeepEachBlockToItsUser.
	firstSamToolsPort = testFirstSamToolsPort
	// The tests do not run as root: the service's group is what the Mac's service would have.
	useSamToolsGroup = func() error { return nil }
	serviceGroup = func() int { return samToolsGroup }
	loadPF = func(_ context.Context, anchor, rules string) error {
		pfLoaded.Lock()
		defer pfLoaded.Unlock()
		pfLoaded.rules[anchor] = rules
		return nil
	}
}

// testFirstSamToolsPort puts the blocks at 22000 to 29999 and the guard's ports at 30000 to 30007:
// above the chats' own ports (firstPort) and below Linux's ephemeral ports.
const testFirstSamToolsPort = 22000

// atDefaultSamToolsPorts runs a test that reads rule text at the Mac's real ports. It binds nothing.
func atDefaultSamToolsPorts(t *testing.T) {
	firstSamToolsPort = defaultFirstSamToolsPort
	t.Cleanup(func() { firstSamToolsPort = testFirstSamToolsPort })
}

func loadedSamToolsRules() string {
	pfLoaded.Lock()
	defer pfLoaded.Unlock()
	return pfLoaded.rules[samToolsAnchor()]
}

// fakeFilter answers as a Mac whose rules are in force, unless a test changes an answer.
type fakeFilter struct {
	info, anchor, accounts string
	pfctlFails             bool
	owner, outsider        func() (bool, error)
	users                  []int
}

// inForce has workspaces numbered 0 and 3.
func inForce() *fakeFilter {
	anchor, accounts := filterRules([]int{0, 3})
	return &fakeFilter{
		info: "Status: Enabled for 3 days\n", anchor: anchor, accounts: accounts,
		owner:    func() (bool, error) { return false, nil },
		outsider: func() (bool, error) { return true, nil },
	}
}

func (f *fakeFilter) pfctl(_ context.Context, args ...string) (string, error) {
	if f.pfctlFails {
		return "", errors.New("pfctl: permission denied")
	}
	switch strings.Join(args, " ") {
	case "-s info":
		return f.info, nil
	case "-a " + filterAnchor + " -s rules":
		return f.anchor, nil
	case "-a " + samToolsAnchor() + " -s rules":
		return f.accounts, nil
	}
	return "", errors.New("unexpected pfctl " + strings.Join(args, " "))
}

func (f *fakeFilter) connection(_ context.Context, user, port int) (bool, error) {
	f.users = append(f.users, user)
	if port < samToolsProbePort() || port >= samToolsProbePort()+samToolsProbeCount {
		return false, errors.New("a test connection to another port")
	}
	if user == probeOwner {
		return f.owner()
	}
	return f.outsider()
}

func TestTheFilterCheckPassesOnlyWhenTheRulesAreInForce(t *testing.T) {
	if err := guardFilter(t.Context(), samToolsProbePort(), []int{0, 3}, inForce()); err != nil {
		t.Fatalf("rules in force failed the check: %v", err)
	}
	f := inForce()
	_ = guardFilter(t.Context(), samToolsProbePort(), []int{0, 3}, f)
	if len(f.users) != 2 || f.users[0] != probeOwner || f.users[1] != probeOutsider {
		t.Errorf("tested as users %v, not the check's own two", f.users)
	}

	exitCode := func(code int) error { return exec.Command("sh", "-c", "exit "+string(rune('0'+code))).Run() }
	for name, change := range map[string]func(*fakeFilter){
		"pfctl fails":           func(f *fakeFilter) { f.pfctlFails = true },
		"filter off":            func(f *fakeFilter) { f.info = "Status: Disabled\n" },
		"anchor flushed":        func(f *fakeFilter) { f.anchor = "" },
		"anchor lost its jump":  func(f *fakeFilter) { f.anchor = strings.ReplaceAll(f.anchor, "anchor \"samtools\"", "pass") },
		"one account rule gone": func(f *fakeFilter) { f.accounts = f.accounts[strings.Index(f.accounts, "\n")+1:] },
		"a block's rules gone":  func(f *fakeFilter) { f.accounts = strings.ReplaceAll(f.accounts, blockPorts(3), blockPorts(4)) },
		"a block's group rule gone": func(f *fakeFilter) {
			f.accounts = strings.ReplaceAll(f.accounts, "port "+blockPorts(3)+" group", "port "+blockPorts(4)+" group")
		},
		"guard port rules gone": func(f *fakeFilter) {
			f.accounts = strings.ReplaceAll(f.accounts, "port "+probePorts()+" ", fmt.Sprintf("port %d:%d ", samToolsProbePort(), samToolsProbePort()+samToolsProbeCount-2))
		},
		"account rules flushed":   func(f *fakeFilter) { f.accounts = "" },
		"owner refused":           func(f *fakeFilter) { f.owner = func() (bool, error) { return true, nil } },
		"outsider connects":       func(f *fakeFilter) { f.outsider = func() (bool, error) { return false, nil } },
		"outsider test broke":     func(f *fakeFilter) { f.outsider = func() (bool, error) { return refusal(exitCode(2)) } },
		"outsider test timed out": func(f *fakeFilter) { f.outsider = func() (bool, error) { return false, context.DeadlineExceeded } },
	} {
		f := inForce()
		change(f)
		if err := guardFilter(t.Context(), samToolsProbePort(), []int{0, 3}, f); !errors.Is(err, errFilterMissing) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if err := guardFilter(t.Context(), 0, []int{0, 3}, inForce()); !errors.Is(err, errFilterMissing) {
		t.Errorf("the check passed without its own port: %v", err)
	}

	// nc's exit 1 is a refusal; any other failure is not an answer.
	if refused, err := refusal(exitCode(1)); !refused || err != nil {
		t.Errorf("exit 1: %v %v", refused, err)
	}
	if refused, err := refusal(exitCode(2)); refused || err == nil {
		t.Errorf("exit 2: %v %v", refused, err)
	}
	if refused, err := refusal(nil); refused || err != nil {
		t.Errorf("exit 0: %v %v", refused, err)
	}
}

// Any of the guard's ports will do, and a rule left for a number freed since only refuses more.
func TestTheFilterCheckUsesAnyOfItsPortsAndToleratesALeftoverRule(t *testing.T) {
	if err := guardFilter(t.Context(), samToolsProbePort()+5, []int{0, 3}, inForce()); err != nil {
		t.Fatal(err)
	}
	if err := guardFilter(t.Context(), samToolsProbePort()+samToolsProbeCount, []int{0, 3}, inForce()); !errors.Is(err, errFilterMissing) {
		t.Fatalf("a port past the guard's: %v", err)
	}
	if err := guardFilter(t.Context(), samToolsProbePort(), []int{3}, inForce()); err != nil {
		t.Fatal(err)
	}
}

// loadedFilter answers with the rules SAM last loaded, as pfctl does.
type loadedFilter struct{ *fakeFilter }

func (f loadedFilter) pfctl(ctx context.Context, args ...string) (string, error) {
	if len(args) == 4 && args[0] == "-a" && args[2] == "-s" {
		pfLoaded.Lock()
		defer pfLoaded.Unlock()
		return pfLoaded.rules[args[1]], nil
	}
	return f.fakeFilter.pfctl(ctx, args...)
}

// The check as the service runs it: rules someone flushed fail it and are loaded again at the next
// check; an account with a user id SAM keeps for the check is named with what to change, and a load
// that failed is tried again once it is changed.
func TestTheFilterCheckLoadsMissingRulesAgain(t *testing.T) {
	layout := Layout{Root: t.TempDir()}
	if err := layout.create(); err != nil {
		t.Fatal(err)
	}
	macFilterSystem = loadedFilter{inForce()}
	defer func() {
		macFilterSystem, lookupUserID, lookupGroupID, samToolsRulesErr = macFilter{}, user.LookupId, user.LookupGroupId, nil
		serviceGroup = func() int { return samToolsGroup }
	}()
	check := func() error { return accountLauncher{layout}.GuardSamTools(t.Context(), samToolsProbePort()) }
	flush := func() {
		pfLoaded.Lock()
		defer pfLoaded.Unlock()
		delete(pfLoaded.rules, filterAnchor)
		delete(pfLoaded.rules, samToolsAnchor())
	}

	flush()
	if err := check(); !errors.Is(err, errFilterMissing) {
		t.Fatalf("the check passed with the rules flushed: %v", err)
	}
	if err := check(); err != nil {
		t.Fatalf("the next check did not load them again: %v", err)
	}

	flush()
	_ = check()
	lookupUserID = func(id string) (*user.User, error) {
		if id == strconv.Itoa(probeOwner) {
			return &user.User{Username: "builder", Uid: id}, nil
		}
		return nil, user.UnknownUserIdError(0)
	}
	if err := check(); !errors.Is(err, errFilterMissing) || !strings.Contains(err.Error(), `account "builder" of this Mac has user id 6202`) {
		t.Fatalf("an account with a reserved user id: %v", err)
	}
	lookupUserID = func(string) (*user.User, error) { return nil, user.UnknownUserIdError(0) }
	if err := check(); err != nil {
		t.Fatalf("still off once the account has another user id: %v", err)
	}

	// A group of the Mac with SAM's group id keeps SAM tools off, naming it.
	flush()
	_ = check()
	lookupGroupID = func(id string) (*user.Group, error) {
		if id == strconv.Itoa(samToolsGroup) {
			return &user.Group{Name: "designers", Gid: id}, nil
		}
		return nil, user.UnknownGroupIdError(id)
	}
	if err := check(); !errors.Is(err, errFilterMissing) || !strings.Contains(err.Error(), `group "designers" of this Mac has group id 6204`) {
		t.Fatalf("a group with SAM's group id: %v", err)
	}
	lookupGroupID = func(id string) (*user.Group, error) { return nil, user.UnknownGroupIdError(id) }
	if err := check(); err != nil {
		t.Fatalf("still off once the group has another id: %v", err)
	}

	// A lookup that fails checked nothing, so the rules stay off until it works.
	flush()
	_ = check()
	lookupUserID = func(string) (*user.User, error) { return nil, errors.New("directory service unavailable") }
	if err := check(); !errors.Is(err, errFilterMissing) || !strings.Contains(err.Error(), "could not check that no account of this Mac has user id 6202") {
		t.Fatalf("a failed account lookup: %v", err)
	}
	lookupUserID = func(string) (*user.User, error) { return nil, user.UnknownUserIdError(0) }
	lookupGroupID = func(string) (*user.Group, error) { return nil, errors.New("directory service unavailable") }
	if err := check(); !errors.Is(err, errFilterMissing) || !strings.Contains(err.Error(), "could not check that no group of this Mac has group id 6204") {
		t.Fatalf("a failed group lookup: %v", err)
	}
	lookupGroupID = func(id string) (*user.Group, error) { return nil, user.UnknownGroupIdError(id) }
	if err := check(); err != nil {
		t.Fatalf("still off once the lookups work: %v", err)
	}

	// A service without SAM's group would have its own listeners refused: the check says so.
	serviceGroup = func() int { return 0 }
	if err := check(); !errors.Is(err, errFilterMissing) || !strings.Contains(err.Error(), "group 0, not 6204") {
		t.Fatalf("a service without SAM's group: %v", err)
	}
	serviceGroup = func() int { return samToolsGroup }
	if err := check(); err != nil {
		t.Fatal(err)
	}
}
