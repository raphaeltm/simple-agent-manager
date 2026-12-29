package machine

import (
	"context"
	"errors"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
)

func TestMain(m *testing.M) {
	// No test may list or end real processes of the Mac's workspace users.
	processUsers = func() ([]int, error) { return nil, nil }
	userProcesses = func(int) ([]process, error) { return nil, nil }
	endProcess = func(int, process) error { return nil }
	endAllAs = func(context.Context, accountLauncher, int) {}
	os.Exit(m.Run())
}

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
	wasList, wasEnd := userProcesses, endProcess
	t.Cleanup(func() { userProcesses, endProcess = wasList, wasEnd })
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
	err := (accountLauncher{}).kill(t.Context(), 3)
	if len(asUser) != killAttempts || slices.ContainsFunc(asUser, func(n int) bool { return n != 3 }) {
		t.Errorf("the user's own kill ran as %v, want _samws3 on each of %d tries", asUser, killAttempts)
	}
	if err == nil || !strings.Contains(err.Error(), "processes of _samws3 are still running") {
		t.Errorf("kill says %v", err)
	}
	if len(procs.ended) != killAttempts {
		t.Errorf("kill tried %d times, want %d", len(procs.ended), killAttempts)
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
