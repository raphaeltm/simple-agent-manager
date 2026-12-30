package machine

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

func TestLaunchdsListOfTurnedOffJobsIsReadExactly(t *testing.T) {
	for _, c := range []struct {
		name, out string
		off       []string
		unread    bool
	}{
		{"none", noneTurnedOff, nil, false},
		{"some", turnedOffList("com.example.a", "disabled", "com.example.b", "enabled"), []string{"com.example.a"}, false},
		{"all turned on again", turnedOffList("com.example.a", "enabled"), nil, false},
		// What older macOS versions print: true for turned off, false for turned on again.
		{"older wording", turnedOffList("com.example.a", "true", "com.example.b", "false"), []string{"com.example.a"}, false},
		// The label is the chat's text, quotes and arrows included: the state is what ends the line.
		{"a label with an arrow in it", "\n\tdisabled services = {\n\t\t\"a\" => disabled\" => enabled\n\t}\n", nil, false},
		{"a state SAM does not know", turnedOffList("com.example.a", "maybe"), nil, true},
		{"a label over two lines", "\n\tdisabled services = {\n\t\t\"a\n\" => disabled\n\t}\n", nil, true},
		{"no end", "\n\tdisabled services = {\n\t\t\"a\" => disabled\n", nil, true},
		{"another heading", "\n\tlogin items = {\n\t}\n", nil, true},
		{"nothing", "", nil, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			off, err := parseTurnedOff(c.out)
			if (err != nil) != c.unread || !slices.Equal(off, c.off) {
				t.Errorf("read %q (%v), want %q, unreadable %v", off, err, c.off, c.unread)
			}
		})
	}
}

// hostOutput hands on what a tool printed without the white space around it, so the parser reads
// launchctl's list after that, not as launchctl printed it (on the Mac, every number was held
// "unreadable" because the first empty line and the heading's tab were gone).
func TestLaunchdsListIsReadAsHostOutputHandsItOn(t *testing.T) {
	for _, c := range []struct {
		name, printed string
		off           []string
	}{
		{"none", noneTurnedOff, nil},
		{"some", turnedOffList("com.example.a", "disabled", "com.example.b", "enabled"), []string{"com.example.a"}},
		{"all turned on again", turnedOffList("com.d3t.none", "enabled"), nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			out, err := output(context.Background(), "/bin/sh", "-c", `printf '%s' "$1"`, "sh", c.printed)
			if err != nil {
				t.Fatal(err)
			}
			off, err := parseTurnedOff(out)
			if err != nil || !slices.Equal(off, c.off) {
				t.Errorf("read %q (%v) from %q, want %q", off, err, out, c.off)
			}
		})
	}
}

// launchdRecordsFor gives one test a folder of launchd records, with one for each user given.
func launchdRecordsFor(t *testing.T, ids ...string) string {
	t.Helper()
	was := launchdRecords
	t.Cleanup(func() { launchdRecords = was })
	launchdRecords = t.TempDir()
	for _, id := range ids {
		if err := os.WriteFile(filepath.Join(launchdRecords, "disabled."+id+".plist"), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return launchdRecords
}

// launchdRecordsElsewhere makes launchd answer for every user, as on a macOS that keeps its records
// somewhere else.
func launchdRecordsElsewhere(t *testing.T) {
	t.Helper()
	launchdRecords = filepath.Join(launchdRecordsFor(t), "nowhere")
}

// launchctl's list is asked for only for a user launchd keeps a record of, so a list SAM cannot read
// holds the number of a chat that turned jobs off, not every number of the Mac (on the Mac, every
// number was held when the list was read for all of them).
func TestOnlyAUserLaunchdKeepsARecordOfIsAskedAbout(t *testing.T) {
	const unreadable = "disabled services = [\n\tsomething new\n]\n"
	for _, c := range []struct {
		name         string
		folder       string // "record", "none", "missing" (kept elsewhere) or "closed"
		listing      string
		asked, held  bool
		couldNotLook bool
	}{
		{name: "no record, a list SAM cannot read", folder: "none", listing: unreadable},
		// Only the user's labels make the list unreadable where launchd keeps records SAM reads: held,
		// as something the user left, so that the chat's deletion goes on once the number is retired.
		{name: "a record, a list SAM cannot read", folder: "record", listing: unreadable, asked: true, held: true},
		{name: "a record, none turned off", folder: "record", listing: noneTurnedOff, asked: true},
		{name: "a record, one turned off", folder: "record", listing: turnedOffList("com.example.a", "disabled"), asked: true, held: true},
		{name: "records kept elsewhere, one turned off", folder: "missing", listing: turnedOffList("com.example.a", "disabled"), asked: true, held: true},
		{name: "records kept elsewhere, a list SAM cannot read", folder: "missing", listing: unreadable, asked: true, couldNotLook: true},
		{name: "records that cannot be looked at", folder: "closed", listing: noneTurnedOff, couldNotLook: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			records := launchdRecordsFor(t)
			switch c.folder {
			case "record":
				launchdRecordsFor(t, "5203")
			case "missing":
				launchdRecords = filepath.Join(records, "nowhere")
			case "closed":
				if os.Geteuid() == 0 {
					t.Skip("root looks into a closed folder")
				}
				if err := os.Chmod(records, 0); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(records, 0o700) })
			}
			asked := 0
			was, wasRun := hostOutput, hostRun
			t.Cleanup(func() { hostOutput, hostRun = was, wasRun })
			hostOutput = func(context.Context, string, ...string) (string, error) {
				asked++
				return strings.TrimSpace(c.listing), nil // as output hands it on
			}
			hostRun = func(context.Context, string, ...string) error { return nil }
			if err := turnOnAgain(t.Context(), "5203"); (err != nil) != c.couldNotLook {
				t.Errorf("turning on again: %v", err)
			}
			err := turnedOffLeft(t.Context(), "_samws3", "5203")
			if (asked > 0) != c.asked {
				t.Errorf("launchd asked %d times, want asked %v", asked, c.asked)
			}
			if onlyHeldByLaunchd(err) != c.held || isLeftover(err) || (err != nil && !onlyHeldByLaunchd(err)) != c.couldNotLook {
				t.Errorf("the check says %v, want held %v, could not look %v", err, c.held, c.couldNotLook)
			}
		})
	}
}

// The same through the real output, which cannot run launchctl here: a user without a record is
// clear without it, and one with a record cannot be looked at.
func TestAUserWithoutALaunchdRecordIsClearWithoutLaunchctl(t *testing.T) {
	was := hostOutput
	t.Cleanup(func() { hostOutput = was })
	hostOutput = output
	if _, err := os.Stat("/bin/launchctl"); err == nil {
		t.Skip("this computer has launchctl")
	}
	launchdRecordsFor(t, "5204")
	if err := turnedOffLeft(t.Context(), "_samws3", "5203"); err != nil {
		t.Errorf("a user without a record: %v", err)
	}
	if err := turnedOffLeft(t.Context(), "_samws4", "5204"); err == nil || isFound(err) {
		t.Errorf("a user with a record and no launchctl: %v, want could not look", err)
	}
}

// launchctlOf stands in for launchctl: it prints the jobs turned off and turns them on when told to.
type launchctlOf struct {
	off     []string
	enabled []string
	// failAt, when set, fails the enable of that label.
	failAt string
	// domain: launchd makes the user's domain, with a process of the user in it, when asked about the
	// user or told to turn a job of it on; bootout takes it away.
	domain bool
}

func (l *launchctlOf) use(t *testing.T) {
	t.Helper()
	launchdRecordsFor(t, "5203")
	was, wasRun, wasBootOut := hostOutput, hostRun, bootOut
	t.Cleanup(func() { hostOutput, hostRun, bootOut = was, wasRun, wasBootOut })
	bootOut = func(_ context.Context, id int) error {
		if id != 5203 {
			return fmt.Errorf("unexpected bootout of user %d", id)
		}
		l.domain = false
		return nil
	}
	hostOutput = func(_ context.Context, tool string, args ...string) (string, error) {
		if tool != "/bin/launchctl" || !slices.Equal(args, []string{"print-disabled", "user/5203"}) {
			return "", fmt.Errorf("unexpected %s %q", tool, args)
		}
		l.domain = true
		var jobs []string
		for _, label := range l.off {
			jobs = append(jobs, label, "disabled")
		}
		for _, label := range l.enabled {
			jobs = append(jobs, label, "enabled")
		}
		return turnedOffList(jobs...), nil
	}
	hostRun = func(_ context.Context, tool string, args ...string) error {
		label, ok := strings.CutPrefix(args[len(args)-1], "user/5203/")
		if tool != "/bin/launchctl" || len(args) != 2 || args[0] != "enable" || !ok {
			return fmt.Errorf("unexpected %s %q", tool, args)
		}
		l.domain = true
		if label == l.failAt {
			return errors.New("launchctl failed")
		}
		l.off = slices.DeleteFunc(l.off, func(off string) bool { return off == label })
		l.enabled = append(l.enabled, label)
		return nil
	}
}

func TestTheClearTurnsOnAgainWhatTheUserTurnedOff(t *testing.T) {
	l := &launchctlOf{off: []string{"com.example.a", "com.example.b"}}
	l.use(t)
	if err := turnOnAgain(t.Context(), "5203"); err != nil {
		t.Fatal(err)
	}
	if err := turnedOffLeft(t.Context(), accountName(3), "5203"); err != nil {
		t.Errorf("the check still finds %v", err)
	}
	if want := []string{"com.example.a", "com.example.b"}; !slices.Equal(l.enabled, want) {
		t.Errorf("turned on %q, want %q", l.enabled, want)
	}
}

// One job that stays turned off holds the number: a label SAM does not pass back to launchctl, or one
// launchd would not turn on.
// launchd makes a user's domain when asked about the user, and starts a process of the user in it
// that it starts again when it ends: after the clear's kill, the check would count it as the chat's
// (on the Mac, every number a clear asked launchd about kept such a process). The clear and the check
// take the domain away again, also when they fail.
func TestAskingLaunchdAboutAUserLeavesItNoDomain(t *testing.T) {
	for _, c := range []struct {
		name string
		l    launchctlOf
	}{
		{"none turned off", launchctlOf{}},
		{"turned on again", launchctlOf{off: []string{"com.example.a"}}},
		{"an enable that fails", launchctlOf{off: []string{"com.example.a"}, failAt: "com.example.a"}},
		{"more than the limit", launchctlOf{off: strings.Fields(strings.Repeat("com.example.a ", launchdEnableLimit+1))}},
	} {
		t.Run(c.name, func(t *testing.T) {
			l := c.l
			l.use(t)
			_ = turnOnAgain(t.Context(), "5203")
			if l.domain {
				t.Error("the clear left the user a domain in launchd")
			}
			_ = turnedOffLeft(t.Context(), accountName(3), "5203")
			if l.domain {
				t.Error("the check left the user a domain in launchd")
			}
		})
	}
}

// The limit is on the jobs turned off, which the clear would turn on: a record that names many jobs
// turned on, as one where an administrator turned on what a chat turned off, holds nothing back.
func TestARecordWithManyJobsTurnedOnHoldsNothingBack(t *testing.T) {
	l := &launchctlOf{enabled: strings.Fields(strings.Repeat("com.example.on ", launchdEnableLimit+1)), off: []string{"com.example.off"}}
	l.use(t)
	if err := turnOnAgain(t.Context(), "5203"); err != nil {
		t.Fatal(err)
	}
	if slices.Contains(l.off, "com.example.off") {
		t.Error("the clear did not turn on the one job turned off")
	}
	if err := turnedOffLeft(t.Context(), accountName(3), "5203"); err != nil {
		t.Errorf("the check says %v, want clear", err)
	}
}

// Labels with @, as Homebrew's, are what honest jobs use, and are turned on again.
func TestALabelWithAnAtIsTurnedOnAgain(t *testing.T) {
	l := &launchctlOf{off: []string{"homebrew.mxcl.postgresql@16"}}
	l.use(t)
	if err := turnOnAgain(t.Context(), "5203"); err != nil {
		t.Fatal(err)
	}
	if err := turnedOffLeft(t.Context(), accountName(3), "5203"); err != nil {
		t.Errorf("the check still finds %v", err)
	}
}

func TestAJobThatStaysTurnedOffHoldsTheNumber(t *testing.T) {
	for _, c := range []struct{ name, label, failAt string }{
		{"a label naming another domain", "user/0/com.example.x", ""},
		{"a label with a space", "com.example a", ""},
		{"launchd refuses", "com.example.a", "com.example.a"},
	} {
		t.Run(c.name, func(t *testing.T) {
			l := &launchctlOf{off: []string{c.label}, failAt: c.failAt}
			l.use(t)
			_ = turnOnAgain(t.Context(), "5203")
			if err := turnedOffLeft(t.Context(), accountName(3), "5203"); !onlyHeldByLaunchd(err) || !strings.Contains(err.Error(), "administrator") {
				t.Errorf("the check says %v, want the number held with who can turn it on", err)
			}
			if len(l.enabled) > 0 {
				t.Errorf("turned on %q", l.enabled)
			}
		})
	}
}

// Past the limit, the clear turns nothing on and the check holds the number with its own reason, in
// one listing: no loop of launchctl over ten thousand jobs. Ten thousand entries still fit in the
// bytes SAM reads; a longer list has its own reason (TestALaunchdListLongerThanSAMReadsHoldsTheNumber).
func TestMoreJobsTurnedOffThanTheLimitHoldTheNumberWithItsOwnReason(t *testing.T) {
	l := &launchctlOf{}
	for i := range 10_000 {
		l.off = append(l.off, "com.example.job"+strconv.Itoa(i))
	}
	l.use(t)
	if err := turnOnAgain(t.Context(), "5203"); err != nil {
		t.Fatal(err)
	}
	if len(l.enabled) > 0 {
		t.Errorf("turned on %d jobs past the limit", len(l.enabled))
	}
	err := turnedOffLeft(t.Context(), accountName(3), "5203")
	if !onlyHeldByLaunchd(err) || !strings.Contains(err.Error(), "turned off 10000 jobs") || !strings.Contains(err.Error(), "more than the "+strconv.Itoa(launchdEnableLimit)) {
		t.Errorf("the check says %v", err)
	}
}

// A try that runs out of time stops, and the next goes on from launchd's list.
func TestTurningJobsOnAgainStopsWhenTheTryRunsOutAndGoesOnInTheNext(t *testing.T) {
	l := &launchctlOf{off: []string{"com.example.a", "com.example.b", "com.example.c"}}
	l.use(t)
	run := hostRun
	ctx, cancel := context.WithCancel(t.Context())
	hostRun = func(c context.Context, tool string, args ...string) error {
		err := run(c, tool, args...)
		cancel() // the try runs out after its first job
		return err
	}
	if err := turnOnAgain(ctx, "5203"); !errors.Is(err, context.Canceled) {
		t.Errorf("the try ended with %v", err)
	}
	if len(l.enabled) != 1 {
		t.Fatalf("turned on %q in a try that ran out after one", l.enabled)
	}
	hostRun = run
	if err := turnOnAgain(t.Context(), "5203"); err != nil {
		t.Fatal(err)
	}
	if len(l.off) != 0 {
		t.Errorf("still turned off after the next try: %q", l.off)
	}
}

func TestTheLimitOfJobsTurnedOnAgainIsItsDefaultUnlessSetWell(t *testing.T) {
	if launchdEnableLimit != defaultLaunchdEnableLimit {
		t.Errorf("the service starts with a limit of %d, want %d", launchdEnableLimit, defaultLaunchdEnableLimit)
	}
	for value, want := range map[string]int{"": 256, "10": 10, "0": 256, "x": 256, "10001": 256, "10000": 10000} {
		if got := countSetting(launchdEnableLimitEnv, value, defaultLaunchdEnableLimit, 1, maxLaunchdEnableLimit); got != want {
			t.Errorf("%q gives %d, want %d", value, got, want)
		}
	}
}

// Nobody signs in as a chat's user, over ssh either: its shell runs nothing and it has no password.
func TestAChatsUserHasNoShellAndNoPassword(t *testing.T) {
	was := dscl
	t.Cleanup(func() { dscl = was })
	var made [][]string
	dscl = func(_ context.Context, args ...string) error {
		made = append(made, args)
		return nil
	}
	if err := (accountLauncher{layout: Layout{Root: t.TempDir()}}).createAccount(t.Context(), 3, "/nowhere"); err != nil {
		t.Fatal(err)
	}
	for _, want := range [][]string{
		{"-create", "/Users/_samws3", "UserShell", "/usr/bin/false"},
		{"-create", "/Users/_samws3", "Password", "*"},
	} {
		if !slices.ContainsFunc(made, func(args []string) bool { return slices.Equal(args, want) }) {
			t.Errorf("the user was not made with %q: %q", want, made)
		}
	}
}
