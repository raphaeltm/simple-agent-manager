package machine

import (
	"context"
	"errors"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// onTheProcessList gives kill a fake process list: pids run as uids until they are ended.
type onTheProcessList struct {
	mu       sync.Mutex
	running  map[int]int // pid: uid
	stubborn map[int]bool
	ended    []int
	broken   error
}

func (p *onTheProcessList) use(t *testing.T) {
	t.Helper()
	wasList, wasEnd, wasAll, wasBootOut := userProcesses, endProcess, endAllAs, bootOut
	t.Cleanup(func() { userProcesses, endProcess, endAllAs, bootOut = wasList, wasEnd, wasAll, wasBootOut })
	endAllAs = func(context.Context, accountLauncher, int) {}
	bootOut = func(context.Context, int) error { return nil }
	userProcesses = func(uid int) ([]process, error) {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.broken != nil {
			return nil, p.broken
		}
		var found []process
		for pid, owner := range p.running {
			if owner == uid {
				found = append(found, process{pid: pid, started: int64(pid) * 10})
			}
		}
		slices.SortFunc(found, func(a, b process) int { return a.pid - b.pid })
		return found, nil
	}
	endProcess = func(uid int, proc process) error {
		pid := proc.pid
		p.mu.Lock()
		defer p.mu.Unlock()
		p.ended = append(p.ended, pid)
		if !p.stubborn[pid] {
			delete(p.running, pid)
		}
		return nil
	}
}

func TestKillEndsEveryProcessOfTheUserAndNoOther(t *testing.T) {
	// 4242 and 4243 are the user's, however they got its ID (processesOf); 4244 is another user's.
	procs := &onTheProcessList{running: map[int]int{4242: firstUserID + 3, 4243: firstUserID + 3, 4244: firstUserID + 4}}
	procs.use(t)
	if err := (accountLauncher{}).kill(t.Context(), 3); err != nil {
		t.Fatal(err)
	}
	slices.Sort(procs.ended)
	if !slices.Equal(procs.ended, []int{4242, 4243}) {
		t.Errorf("kill ended %v", procs.ended)
	}
	if _, ok := procs.running[4244]; !ok {
		t.Error("kill ended a process of another user")
	}
}

func TestKillSaysSoWhenAProcessOfTheUserStays(t *testing.T) {
	procs := &onTheProcessList{running: map[int]int{4242: firstUserID + 3}, stubborn: map[int]bool{4242: true}}
	procs.use(t)
	wasAll := endAllAs
	t.Cleanup(func() { endAllAs = wasAll })
	var asUser []int
	endAllAs = func(_ context.Context, _ accountLauncher, number int) { asUser = append(asUser, number) }
	ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	err := (accountLauncher{}).kill(ctx, 3)
	if len(asUser) < 2 || slices.ContainsFunc(asUser, func(n int) bool { return n != 3 }) {
		t.Errorf("the user's own kill ran as %v, want _samws3 on each try", asUser)
	}
	if err == nil || !strings.Contains(err.Error(), "processes of _samws3 may still run") {
		t.Errorf("kill says %v", err)
	}
	if len(procs.ended) != len(asUser) {
		t.Errorf("kill ended the process %d times in %d tries", len(procs.ended), len(asUser))
	}
}

func TestKillStopsLaunchdAgainOnceTheProcessesAreGone(t *testing.T) {
	procs := &onTheProcessList{running: map[int]int{}}
	procs.use(t)
	wasList := userProcesses
	var steps []string
	userProcesses = func(uid int) ([]process, error) { steps = append(steps, "look"); return wasList(uid) }
	bootOut = func(context.Context, int) error { steps = append(steps, "bootout"); return nil }
	if err := (accountLauncher{}).kill(t.Context(), 3); err != nil {
		t.Fatal(err)
	}
	round := append([]string{"bootout"}, slices.Repeat([]string{"look"}, emptyLooks)...)
	if want := slices.Concat(round, round); !slices.Equal(steps, want) {
		t.Errorf("kill did %v, want %v", steps, want)
	}
}

func TestKillSignalsTheUserEvenWhenLaunchdDoesNotAnswer(t *testing.T) {
	procs := &onTheProcessList{running: map[int]int{4242: firstUserID + 3}}
	procs.use(t)
	wasBootOut, wasAll := bootOut, endAllAs
	t.Cleanup(func() { bootOut, endAllAs = wasBootOut, wasAll })
	bootOut = func(ctx context.Context, _ int) error { <-ctx.Done(); return ctx.Err() } // launchd waits
	signalled := 0
	endAllAs = func(context.Context, accountLauncher, int) { signalled++ }
	if err := (accountLauncher{}).kill(t.Context(), 3); err != nil {
		t.Fatalf("kill says %v", err)
	}
	if signalled == 0 || !slices.Contains(procs.ended, 4242) {
		t.Errorf("kill signalled the user %d times and ended %v", signalled, procs.ended)
	}
}

func TestKillThatRunsOutOfTimeDoesNotSayTheUserIsGone(t *testing.T) {
	procs := &onTheProcessList{running: map[int]int{4242: firstUserID + 3}}
	procs.use(t)
	ended, end := context.WithCancel(t.Context())
	end()
	if err := (accountLauncher{}).kill(ended, 3); err == nil || !strings.Contains(err.Error(), "may still run") {
		t.Errorf("kill says %v", err)
	}
}

func TestKillThatCannotListTheProcessesFails(t *testing.T) {
	procs := &onTheProcessList{broken: errors.New("sysctl: not permitted")}
	procs.use(t)
	if err := (accountLauncher{}).kill(t.Context(), 3); err == nil || !strings.Contains(err.Error(), "could not list the processes of _samws3") {
		t.Errorf("kill says %v", err)
	}
}

func TestAProcessOfTheUserIsOneWithItsIDInAnyPlace(t *testing.T) {
	const uid = 5203
	for _, c := range []struct {
		name string
		p    processInfo
		want bool
	}{
		{"real", processInfo{pid: 70, ruid: uid, euid: 501, svuid: 501}, true},
		{"effective", processInfo{pid: 70, ruid: 501, euid: uid, svuid: 501}, true},
		{"saved", processInfo{pid: 70, ruid: 501, euid: 501, svuid: uid}, true},
		{"another user", processInfo{pid: 70, ruid: 501, euid: 501, svuid: 501}, false},
		{"ended", processInfo{pid: 70, ruid: uid, euid: uid, svuid: uid, zombie: true}, false},
		{"launchd", processInfo{pid: 1, ruid: uid, euid: uid, svuid: uid}, false},
		{"the kernel", processInfo{pid: 0, ruid: uid, euid: uid, svuid: uid}, false},
		{"a daemon of root that borrows the ID", processInfo{pid: 70, ruid: 0, euid: uid, svuid: 0}, false},
		{"set-user-ID of the user, run by root", processInfo{pid: 70, ruid: 0, euid: uid, svuid: uid}, true},
	} {
		if got := c.p.runsAs(uid); got != c.want {
			t.Errorf("%s: runsAs = %v", c.name, got)
		}
	}
}

func TestOnlyTheListedProcessIsEnded(t *testing.T) {
	const uid = 5203
	listed := process{pid: 70, started: 1000}
	if !stillTheSame(listed, processInfo{pid: 70, started: 1000, ruid: 501, euid: uid}, uid) {
		t.Error("the listed process is not ended")
	}
	if stillTheSame(listed, processInfo{pid: 70, started: 2000, ruid: 501, euid: uid}, uid) {
		t.Error("a new process with the same ID is ended")
	}
	if stillTheSame(listed, processInfo{pid: 70, started: 1000, ruid: 501, euid: 501}, uid) {
		t.Error("a process that no longer runs as the user is ended")
	}
}

func TestAListOfProcessesWithoutThisProgramIsRefused(t *testing.T) {
	if _, err := complete(nil); !errors.Is(err, errIncompleteProcessList) {
		t.Errorf("an empty list: %v", err)
	}
	if _, err := complete([]processInfo{{pid: 1}, {pid: os.Getpid() + 1}}); !errors.Is(err, errIncompleteProcessList) {
		t.Errorf("a list without this program: %v", err)
	}
	if all, err := complete([]processInfo{{pid: 1}, {pid: os.Getpid()}}); err != nil || len(all) != 2 {
		t.Errorf("a whole list: %v %v", all, err)
	}
}

// TestTheProcessListMatchesEveryIDOfAUser drives both readers of the kernel's list with processes that
// hold the user's ID in one place only, so a reader that went back to the effective ID alone fails.
func TestTheProcessListMatchesEveryIDOfAUser(t *testing.T) {
	const uid = firstUserID + 7
	was, wasUsers := kernelProcesses, processUsers
	t.Cleanup(func() { kernelProcesses, processUsers = was, wasUsers })
	kernelProcesses = func() ([]processInfo, error) {
		return []processInfo{
			{pid: 71, started: 1, ruid: uid, euid: 501, svuid: 501, command: "real"},      // real only
			{pid: 72, started: 2, ruid: 501, euid: uid, svuid: 501, command: "effective"}, // effective only
			{pid: 73, started: 3, ruid: 501, euid: 501, svuid: uid, command: "saved"},     // saved only
			{pid: 74, started: 4, ruid: 501, euid: 501, svuid: 501},                       // another user
			{pid: 75, started: 5, ruid: uid, euid: uid, svuid: uid, zombie: true},         // ended
		}, nil
	}
	found, err := processesOf(uid)
	if err != nil {
		t.Fatal(err)
	}
	want := []process{{pid: 71, started: 1, command: "real"}, {pid: 72, started: 2, command: "effective"}, {pid: 73, started: 3, command: "saved"}}
	if !slices.Equal(found, want) {
		t.Errorf("processesOf = %v, want %v", found, want)
	}
	// running reads the same list: a chat whose ID is real-only or saved-only still runs.
	for _, c := range []struct {
		name string
		p    processInfo
	}{
		{"real", processInfo{pid: 81, ruid: firstUserID + 2, euid: 501, svuid: 501}},
		{"saved", processInfo{pid: 82, ruid: 501, euid: 501, svuid: firstUserID + 2}},
	} {
		kernelProcesses = func() ([]processInfo, error) { return []processInfo{c.p}, nil }
		processUsers = usersOfProcesses
		running, err := (accountLauncher{}).running()
		if err != nil || !slices.Equal(running, []int{2}) {
			t.Errorf("%s ID only: running = %v, %v; want [2]", c.name, running, err)
		}
	}
}
