package machine

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func (l macLauncher) Quiet(ctx context.Context, id string) (string, []process, error) {
	return l.accounts.Quiet(ctx, id)
}

// fakeAccountProcesses stands in for the kernel's list: each user ID runs the processes it is given
// until they are ended, and launchd's stops are counted.
type fakeAccountProcesses struct {
	mu       sync.Mutex
	running  map[int][]process
	ended    []int
	bootOuts []int
	lists    int
	// stopping, when set, is called before each of launchd's stops of a user, outside the lock.
	stopping func(uid int)
	// broken users' processes cannot be listed.
	broken map[int]bool
}

func useFakeAccountProcesses(t *testing.T) *fakeAccountProcesses {
	t.Helper()
	f := &fakeAccountProcesses{running: map[int][]process{}}
	wasList, wasEnd, wasBootOut, wasAll := userProcesses, endProcess, bootOut, endAllAs
	t.Cleanup(func() { userProcesses, endProcess, bootOut, endAllAs = wasList, wasEnd, wasBootOut, wasAll })
	endAllAs = func(context.Context, accountLauncher, int) {} // the kill as the user itself: not in these tests
	userProcesses = func(uid int) ([]process, error) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.lists++
		if f.broken[uid] {
			return nil, errors.New("sysctl failed")
		}
		return slices.Clone(f.running[uid]), nil
	}
	endProcess = func(uid int, p process) error {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.ended = append(f.ended, p.pid)
		f.running[uid] = slices.DeleteFunc(f.running[uid], func(q process) bool { return q.pid == p.pid })
		return nil
	}
	bootOut = func(_ context.Context, uid int) error {
		if f.stopping != nil {
			f.stopping(uid)
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		f.bootOuts = append(f.bootOuts, uid)
		return nil
	}
	return f
}

func (f *fakeAccountProcesses) start(uid int, p process) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.running[uid] = append(f.running[uid], p)
}

func (f *fakeAccountProcesses) isRunning(uid, pid int) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.ContainsFunc(f.running[uid], func(p process) bool { return p.pid == pid })
}

// waitFor polls until done says so, for up to 5 s.
func waitFor(t *testing.T, what string, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		if done() {
			return
		}
	}
	t.Fatalf("timed out waiting: %s", what)
}

// useQuietInterval shortens the check's interval for one test.
func useQuietInterval(t *testing.T, d time.Duration) {
	t.Helper()
	was := quietInterval
	quietInterval = d
	t.Cleanup(func() { quietInterval = was })
}

// runKeep runs the service's keep loop until the returned stop is called (also at cleanup).
func runKeep(t *testing.T, r *rig) (stop func()) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); r.slots.keep(ctx) }()
	stop = sync.OnceFunc(func() { cancel(); <-done })
	t.Cleanup(stop)
	return stop
}

func (f *fakeAccountProcesses) listed() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.lists
}

func (f *fakeAccountProcesses) endedAndStops() ([]int, []int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.ended), slices.Clone(f.bootOuts)
}

func (r *rig) userOf(t *testing.T, workspace string) int {
	t.Helper()
	number, err := accountLauncher{r.layout}.number(r.layout.SlotDir(workspace))
	if err != nil {
		t.Fatal(err)
	}
	return firstUserID + number
}

// The service looks at sleeping accounts on its own, every quietInterval, from its start: SAM need
// not answer, and need not keep any files.
func TestWhatRunsAsASleepingAccountIsEnded(t *testing.T) {
	r := newMacRig(t)
	r.asleep(t, "WS1")
	procs := useFakeAccountProcesses(t)
	uid := r.userOf(t, "WS1")
	procs.start(uid, process{pid: 4242, started: 1, command: "distnoted"})
	procs.start(uid, process{pid: 4243, started: 2, command: "cfprefsd"})
	// The guide and the PR say 15 s; the tests below shorten it.
	if quietInterval > 15*time.Second {
		t.Fatalf("quietInterval is %v, the guide says 15 s", quietInterval)
	}
	useQuietInterval(t, 10*time.Millisecond)
	logged := &lockedBuffer{}
	was := slog.Default()
	t.Cleanup(func() { slog.SetDefault(was) })
	slog.SetDefault(slog.New(slog.NewTextHandler(logged, nil)))
	stop := runKeep(t, r)

	var ended, stops []int
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if ended, stops = procs.endedAndStops(); len(ended) == 2 {
			break
		}
	}
	if !slices.Contains(ended, 4242) || !slices.Contains(ended, 4243) || !slices.Contains(stops, uid) {
		t.Fatalf("ended %v, launchd stopped %v, want 4242 and 4243 ended and user %d stopped", ended, stops, uid)
	}
	select {
	case <-r.slots.answered:
		t.Fatal("SAM answered in this test, so it does not show the check runs without SAM")
	default:
	}
	if !r.has("WS1", "work/node_modules/big") || r.slots.sleeping("WS1") == nil {
		t.Error("the sleeping chat's files or record went")
	}

	// The check goes on: what starts in the account later, as the helpers macOS starts minutes after
	// a sleep, is ended by the same running loop. The first pass is over first (its line is logged),
	// so its own sweeps cannot be what ends it.
	waitFor(t, "the first pass is over", func() bool { return strings.Contains(logged.String(), "and were ended") })
	procs.start(uid, process{pid: 4244, started: 3, command: "trustd"})
	waitFor(t, "the process started later is ended", func() bool { return !procs.isRunning(uid, 4244) })

	// With nothing running, a pass only reads the list: launchd is not asked again.
	stop()
	_, stops = procs.endedAndStops()
	lists := procs.listed()
	r.slots.quiet(t.Context())
	if procs.listed() == lists {
		t.Fatal("the pass did not look at the sleeping account")
	}
	if _, again := procs.endedAndStops(); len(again) != len(stops) {
		t.Errorf("launchd was asked again with nothing running: %v", again)
	}
}

// Every sleeping account is looked at in one pass, and what ran in it is in the service's log: the
// workspace, how many, and the first quietLogLimit of them by number and name.
func TestEverySleepingAccountIsQuietedAndLogged(t *testing.T) {
	r := newMacRig(t)
	r.asleep(t, "WS1")
	r.asleep(t, "WS2")
	procs := useFakeAccountProcesses(t)
	first, second := r.userOf(t, "WS1"), r.userOf(t, "WS2")
	if first == second {
		t.Fatalf("both chats have user %d", first)
	}
	for i := range quietLogLimit + 5 {
		procs.start(first, process{pid: 1000 + i, started: int64(i), command: fmt.Sprintf("helper%d", i)})
	}
	procs.start(second, process{pid: 2000, started: 1, command: "trustd"})
	var logged bytes.Buffer
	was := slog.Default()
	t.Cleanup(func() { slog.SetDefault(was) })
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))

	r.slots.quiet(t.Context())
	ended, stops := procs.endedAndStops()
	if len(ended) != quietLogLimit+6 || !slices.Contains(stops, first) || !slices.Contains(stops, second) {
		t.Fatalf("ended %d processes, launchd stopped %v, want %d and users %d and %d", len(ended), stops, quietLogLimit+6, first, second)
	}
	lines := strings.Split(strings.TrimSpace(logged.String()), "\n")
	var ws1 string
	for _, line := range lines {
		if strings.Contains(line, "sleeping chat's account") && strings.Contains(line, "workspaceId=WS1") {
			ws1 = line
		}
	}
	if !strings.Contains(ws1, fmt.Sprintf("count=%d", quietLogLimit+5)) || !strings.Contains(ws1, `helper0`) ||
		!strings.Contains(ws1, fmt.Sprintf("helper%d", quietLogLimit-1)) || strings.Contains(ws1, fmt.Sprintf("helper%d", quietLogLimit)) {
		t.Errorf("the log does not name the first %d of %d processes: %q", quietLogLimit, quietLogLimit+5, ws1)
	}
	if !strings.Contains(logged.String(), "workspaceId=WS2") {
		t.Errorf("the second account is not in the log: %s", logged.String())
	}
}

func TestARunningChatIsNotEndedWithTheSleepingOnes(t *testing.T) {
	r := newMacRig(t)
	r.asleep(t, "SLEEPS")
	r.create(t, "RUNS")
	r.runs(t, "RUNS")
	procs := useFakeAccountProcesses(t)
	asleep, running := r.userOf(t, "SLEEPS"), r.userOf(t, "RUNS")
	if asleep == running {
		t.Fatalf("both chats have user %d", asleep)
	}
	procs.start(running, process{pid: 100, started: 1, command: "claude"})
	procs.start(asleep, process{pid: 200, started: 1, command: "trustd"})

	r.slots.quiet(t.Context())
	ended, stops := procs.endedAndStops()
	if slices.Contains(ended, 100) || slices.Contains(stops, running) {
		t.Errorf("the running chat was ended: ended %v, launchd stopped %v", ended, stops)
	}
	if !slices.Contains(ended, 200) {
		t.Errorf("the sleeping account's process runs on: ended %v", ended)
	}
}

// A wake moves the files under the sleeping slot's lock, which the check holds from the moment it
// sees the slot still sleeping until it has ended the account. So a wake that comes during the check
// waits for it, and its chat's processes, which start after the move, are never ended.
func TestAWakeDuringTheCheckWaitsAndItsChatRunsOn(t *testing.T) {
	r := newMacRig(t)
	r.asleep(t, "WS1")
	procs := useFakeAccountProcesses(t)
	uid := r.userOf(t, "WS1")
	procs.start(uid, process{pid: 300, started: 1, command: "lsd"})

	stopping, release := make(chan struct{}), make(chan struct{})
	var stopOnce, releaseOnce sync.Once
	letGo := func() { releaseOnce.Do(func() { close(release) }) }
	defer letGo() // a failure below must not leave the check, and WS1's lock, held
	procs.stopping = func(id int) {
		if id == uid {
			stopOnce.Do(func() { close(stopping); <-release })
		}
	}
	checked := make(chan struct{})
	go func() {
		defer close(checked)
		r.slots.quiet(context.Background())
	}()
	<-stopping // the check holds WS1's lock and is ending its account

	token := r.sam.management(t, "NODE1", "WS2", "user1")
	if w := call(r.http, "POST", "/workspaces", token, route("WS2"),
		map[string]any{"workspaceId": "WS2", "projectId": "proj-WS1", "callbackToken": "cb", "continuesWorkspaceId": "WS1"}); w.Code != http.StatusAccepted {
		t.Fatalf("wake: %d %s", w.Code, w.Body)
	}
	waitFor(t, "the wake waits for WS1's lock to move the files", func() bool { return blockedIn("continueFiles") })
	if !r.has("WS1", "work/node_modules/big") || r.has("WS2", "work/node_modules/big") {
		t.Fatal("the wake took the files while the check of the account was under way")
	}
	letGo()
	<-checked
	if ended, _ := procs.endedAndStops(); !slices.Contains(ended, 300) {
		t.Errorf("the sleeping account's process was not ended: %v", ended)
	}

	r.runs(t, "WS2")
	if !r.has("WS2", "work/node_modules/big") || r.userOf(t, "WS2") != uid {
		t.Fatal("the woken chat did not get its files and its account")
	}
	procs.start(uid, process{pid: 301, started: 3, command: "claude"})
	r.slots.quietOne(context.Background(), r.slots.launcher.(sleepQuieter), "WS1") // the old record, still asleep
	r.slots.quiet(context.Background())
	if ended, _ := procs.endedAndStops(); slices.Contains(ended, 301) {
		t.Errorf("the woken chat's process was ended: %v", ended)
	}
}

// A slot listed as sleeping that woke before the check got its lock is left alone, and so is any slot
// that is not asleep, whatever its account runs. Another sleeping slot of the same list is still ended.
func TestASlotThatWokeSinceItWasListedIsLeftAlone(t *testing.T) {
	r := newMacRig(t)
	r.asleep(t, "WS1")
	r.asleep(t, "WS3")
	listed := r.slots.allSleeping()
	if len(listed) != 2 {
		t.Fatalf("listed %d sleeping slots, want 2", len(listed))
	}
	r.wake(t, "WS2", "WS1", "proj-WS1")
	r.runs(t, "WS2")
	procs := useFakeAccountProcesses(t)
	woke, control := r.userOf(t, "WS2"), r.userOf(t, "WS3")
	procs.start(woke, process{pid: 400, started: 1, command: "claude"})
	procs.start(control, process{pid: 500, started: 1, command: "trustd"})

	quieter := r.slots.launcher.(sleepQuieter)
	for _, slot := range listed {
		r.slots.quietOne(t.Context(), quieter, slot.WorkspaceID)
	}
	r.slots.quietOne(t.Context(), quieter, "WS2")
	ended, stops := procs.endedAndStops()
	if slices.Contains(ended, 400) || slices.Contains(stops, woke) {
		t.Errorf("the running chat's account was ended: ended %v, launchd stopped %v", ended, stops)
	}
	if !slices.Contains(ended, 500) {
		t.Errorf("the other sleeping account was not ended: ended %v", ended)
	}
}

// A slot whose lock is held, by tidy walking its files say, does not hold back the check of the other
// sleeping accounts, and is checked in a later pass once it is free.
func TestABusySlotDoesNotHoldBackTheOthersAndIsCheckedLater(t *testing.T) {
	r := newMacRig(t)
	r.asleep(t, "WS1") // asleep longest, so first in each pass
	r.asleep(t, "WS2")
	procs := useFakeAccountProcesses(t)
	busy, free := r.userOf(t, "WS1"), r.userOf(t, "WS2")
	procs.start(busy, process{pid: 600, started: 1, command: "distnoted"})
	procs.start(free, process{pid: 700, started: 1, command: "cfprefsd"})
	held := r.slots.busyLock("WS1")
	held.Lock()
	unlock := sync.OnceFunc(held.Unlock)
	defer unlock()
	useQuietInterval(t, 10*time.Millisecond)
	logged := &lockedBuffer{}
	was := slog.Default()
	t.Cleanup(func() { slog.SetDefault(was) })
	slog.SetDefault(slog.New(slog.NewTextHandler(logged, nil)))
	runKeep(t, r)

	waitFor(t, "the free slot's account is ended while the other is held", func() bool { return !procs.isRunning(free, 700) })
	// Once that pass is over (its line is logged), kill's own sweeps no longer count as passes.
	waitFor(t, "the pass is over", func() bool { return strings.Contains(logged.String(), "workspaceId=WS2") })
	lists := procs.listed()
	waitFor(t, "more passes run", func() bool { return procs.listed() >= lists+3 })
	if !procs.isRunning(busy, 600) {
		t.Fatal("the held slot's account was ended while its lock was held")
	}
	unlock()
	waitFor(t, "the held slot is checked once it is free", func() bool { return !procs.isRunning(busy, 600) })
}

// When an account cannot be looked at, or its processes cannot be ended, the error is logged with the
// workspace, the account and what ran, it is not logged as ended, the next sleeping account is still
// ended, and the slot's lock is let go.
func TestAnAccountThatCannotBeCheckedIsLoggedAndTheOthersAreNot(t *testing.T) {
	r := newMacRig(t)
	r.asleep(t, "WS1")
	r.asleep(t, "WS3")
	r.asleep(t, "WS2")
	procs := useFakeAccountProcesses(t)
	bad, stuck, good := r.userOf(t, "WS1"), r.userOf(t, "WS3"), r.userOf(t, "WS2")
	procs.broken = map[int]bool{bad: true}
	procs.start(stuck, process{pid: 900, started: 1, command: "keepsgoing"})
	// The first list finds 900; from launchd's stop on, its account cannot be listed, so kill fails.
	procs.stopping = func(uid int) {
		if uid == stuck {
			procs.mu.Lock()
			procs.broken[stuck] = true
			procs.mu.Unlock()
		}
	}
	procs.start(good, process{pid: 800, started: 1, command: "lsd"})
	var logged bytes.Buffer
	was := slog.Default()
	t.Cleanup(func() { slog.SetDefault(was) })
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))

	r.slots.quiet(t.Context())
	out := logged.String()
	var line, stuckLine string
	for _, l := range strings.Split(out, "\n") {
		switch {
		case strings.Contains(l, "and were ended") && (strings.Contains(l, "workspaceId=WS1 ") || strings.Contains(l, "workspaceId=WS3 ")):
			t.Errorf("an account that was not ended is logged as ended: %q", l)
		case strings.Contains(l, "level=ERROR") && strings.Contains(l, "workspaceId=WS1 "):
			line = l
		case strings.Contains(l, "level=ERROR") && strings.Contains(l, "workspaceId=WS3 "):
			stuckLine = l
		}
	}
	if !strings.Contains(line, "could not be ended") || !strings.Contains(line, "user="+accountName(bad-firstUserID)) {
		t.Errorf("no error naming WS1 and its account: %q", out)
	}
	if !strings.Contains(stuckLine, "could not be ended") || !strings.Contains(stuckLine, "user="+accountName(stuck-firstUserID)) ||
		!strings.Contains(stuckLine, "count=1") || !strings.Contains(stuckLine, "keepsgoing") {
		t.Errorf("no error naming WS3, its account and what ran: %q", out)
	}
	if procs.isRunning(good, 800) || !strings.Contains(out, "workspaceId=WS2") {
		t.Errorf("the next account was not ended and logged: %q", out)
	}
	if l := r.slots.busyLock("WS1"); !l.TryLock() {
		t.Error("WS1's lock is still held")
	} else {
		l.Unlock()
	}
}

// blockedIn says whether a goroutine waits for a mutex inside the named function of this package.
func blockedIn(function string) bool {
	buf := make([]byte, 1<<20)
	buf = buf[:runtime.Stack(buf, true)]
	for _, g := range strings.Split(string(buf), "\n\n") {
		if strings.Contains(g, "(*slotManager)."+function+"(") && strings.Contains(g, "Mutex).Lock") {
			return true
		}
	}
	return false
}
