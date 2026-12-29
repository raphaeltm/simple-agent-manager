package machine

import (
	"context"
	"net/http"
	"slices"
	"sync"
	"testing"
	"time"
)

func (l macLauncher) Quiet(ctx context.Context, id string) ([]process, error) {
	return l.accounts.Quiet(ctx, id)
}

// fakeAccountProcesses stands in for the kernel's list: each user ID runs the processes it is given
// until they are ended, and launchd's stops are counted.
type fakeAccountProcesses struct {
	mu       sync.Mutex
	running  map[int][]process
	ended    []int
	bootOuts []int
	// listing, when set, is called before each list of a user, outside the lock.
	listing func(uid int)
}

func useFakeAccountProcesses(t *testing.T) *fakeAccountProcesses {
	t.Helper()
	f := &fakeAccountProcesses{running: map[int][]process{}}
	wasList, wasEnd, wasBootOut := userProcesses, endProcess, bootOut
	t.Cleanup(func() { userProcesses, endProcess, bootOut = wasList, wasEnd, wasBootOut })
	userProcesses = func(uid int) ([]process, error) {
		if f.listing != nil {
			f.listing(uid)
		}
		f.mu.Lock()
		defer f.mu.Unlock()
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
	was := quietInterval
	quietInterval = 10 * time.Millisecond
	t.Cleanup(func() { quietInterval = was })
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); r.slots.keep(ctx) }()
	t.Cleanup(func() { cancel(); <-done })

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

	// With nothing running, a pass only reads the list: launchd is not asked again.
	time.Sleep(20 * quietInterval)
	if _, again := procs.endedAndStops(); len(again) != len(stops) {
		t.Errorf("launchd was asked again with nothing running: %v", again)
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

	listed, release := make(chan struct{}), make(chan struct{})
	var listOnce, releaseOnce sync.Once
	letGo := func() { releaseOnce.Do(func() { close(release) }) }
	defer letGo() // a failure below must not leave the check, and WS1's lock, held
	procs.listing = func(id int) {
		if id == uid {
			listOnce.Do(func() { close(listed); <-release })
		}
	}
	checked := make(chan struct{})
	go func() {
		defer close(checked)
		r.slots.quiet(context.Background())
	}()
	<-listed // the check holds WS1's lock and is about to end its account

	token := r.sam.management(t, "NODE1", "WS2", "user1")
	if w := call(r.http, "POST", "/workspaces", token, route("WS2"),
		map[string]any{"workspaceId": "WS2", "projectId": "proj-WS1", "callbackToken": "cb", "continuesWorkspaceId": "WS1"}); w.Code != http.StatusAccepted {
		t.Fatalf("wake: %d %s", w.Code, w.Body)
	}
	time.Sleep(300 * time.Millisecond) // time enough for an unguarded wake to move the files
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
	r.slots.quiet(context.Background())
	if ended, _ := procs.endedAndStops(); slices.Contains(ended, 301) {
		t.Errorf("the woken chat's process was ended: %v", ended)
	}
}

// A slot listed as sleeping that woke before the check got its lock is left alone, and so is any slot
// that is not asleep, whatever its account runs.
func TestASlotThatWokeSinceItWasListedIsLeftAlone(t *testing.T) {
	r := newMacRig(t)
	r.asleep(t, "WS1")
	r.wake(t, "WS2", "WS1", "proj-WS1")
	r.runs(t, "WS2")
	procs := useFakeAccountProcesses(t)
	uid := r.userOf(t, "WS2")
	procs.start(uid, process{pid: 400, started: 1, command: "claude"})

	quieter := r.slots.launcher.(sleepQuieter)
	r.slots.quietOne(t.Context(), quieter, "WS1")
	r.slots.quietOne(t.Context(), quieter, "WS2")
	if ended, stops := procs.endedAndStops(); len(ended) > 0 || len(stops) > 0 {
		t.Errorf("the running chat's account was ended: ended %v, launchd stopped %v", ended, stops)
	}
}
