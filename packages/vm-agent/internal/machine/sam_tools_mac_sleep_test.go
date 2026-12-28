package machine

import (
	"context"
	"errors"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// workspaceReports are the recorded entries of one workspace with reason.
func (r *rig) workspaceReports(t *testing.T, workspace, reason string) (found []map[string]any) {
	t.Helper()
	for _, entry := range r.reports(t, reason) {
		if got, _ := entry["workspaceId"].(string); got == workspace {
			found = append(found, entry)
		}
	}
	return found
}

func heldByRoot(ports []int) bool {
	for _, port := range ports {
		if bindable(port) {
			return false
		}
	}
	return true
}

// A chat that sleeps keeps its block held, the workspace that wakes it gets SAM tools on that block,
// and the block goes back to the sleeping chat when the new workspace ends without sleeping.
func TestAMacChatThatWakesKeepsItsSamToolsBlock(t *testing.T) {
	r, upstream := macToolsRig(t)
	block := r.block(t, "WS1")
	r.put(t, "WS1", "work/kept")
	r.sleep(t, "WS1")
	if !heldByRoot(block) {
		t.Fatal("a port of the sleeping chat's block could be taken")
	}
	r.wake(t, "WS2", "WS1", "proj-WS1")
	r.runs(t, "WS2")
	if got := r.block(t, "WS2"); !slices.Equal(got, block) {
		t.Fatalf("the woken workspace has block %v, not %v", got, block)
	}
	code, got := r.deliverTo(t, "WS2", sessionBody(upstream.URL+"/mcp"))
	entry := samEntry(t, got)
	if code != http.StatusOK || entry == nil {
		t.Fatalf("%d: the woken workspace's chat has no SAM tools: %v", code, got)
	}
	if port := entryPort(t, entry); !slices.Contains(block, port) {
		t.Fatalf("port %d is outside the block %v", port, block)
	}
	if callListener(t, entry["url"].(string), ""); upstream.last() != "Bearer "+realToken {
		t.Fatalf("the listener sent %q", upstream.last())
	}
	if taken := r.reports(t, "sam_tools_port_taken"); len(taken) != 0 {
		t.Fatalf("the woken workspace's own block was reported taken: %v", taken)
	}

	// The new workspace never slept: its files, and the block, go back to the sleeping chat.
	if status := r.remove(t, "WS2"); status != http.StatusOK || !r.has("WS1", "work/kept") {
		t.Fatalf("delete the woken workspace: %d", status)
	}
	if !heldByRoot(block) {
		t.Fatal("the sleeping chat's block was let go when the workspace that woke it ended")
	}
	if status := r.remove(t, "WS1"); status != http.StatusOK {
		t.Fatalf("delete the chat: %d", status)
	}
	if heldByRoot(block) {
		t.Fatal("the block of a deleted chat is still held")
	}
}

// When a program of one workspace listens on another workspace's port, both workspaces' records say
// so, the first naming the account; the record is resolved once the port is taken back.
func TestAMacPortHeldByAnotherWorkspaceIsRecordedOnBothSides(t *testing.T) {
	r, _ := macToolsRig(t)
	if w := r.create(t, "WS2"); w.Code != http.StatusAccepted {
		t.Fatalf("create: %d", w.Code)
	}
	r.runs(t, "WS2")
	victim := r.block(t, "WS2")
	r.slots.releaseSamToolsPorts("WS2") // as across a restart of the service
	squat, err := net.Listen("tcp", loopbackPort(victim[2]))
	if err != nil {
		t.Fatal(err)
	}
	defer squat.Close()
	r.launcher.mu.Lock()
	r.launcher.holder = firstUserID // WS1 is account number 0
	r.launcher.mu.Unlock()

	if err := r.slots.holdSamToolsPorts("WS2"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "both sides are recorded", func() bool {
		taken := r.workspaceReports(t, "WS2", "sam_tools_port_taken")
		held := r.workspaceReports(t, "WS1", "sam_tools_port_held:WS2")
		return len(taken) == 1 && len(held) == 1 &&
			strings.Contains(taken[0]["message"].(string), "workspace WS1 (account "+accountName(0)+")")
	})
	if !heldByRoot(slices.DeleteFunc(slices.Clone(victim), func(p int) bool { return p == victim[2] })) {
		t.Fatal("the rest of the block is not held")
	}

	_ = squat.Close()
	if err := r.slots.holdSamToolsPorts("WS2"); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the recovery is recorded on both sides", func() bool {
		taken := r.workspaceReports(t, "WS2", "sam_tools_port_taken")
		held := r.workspaceReports(t, "WS1", "sam_tools_port_held:WS2")
		return len(taken) == 2 && taken[1]["level"] == "info" && len(held) == 2 && held[1]["level"] == "info"
	})
	if !heldByRoot(victim) {
		t.Fatal("the freed port was not taken back")
	}
}

// After the service starts again, every workspace's block is held before anything slow: one with no
// chat, and one asleep.
func TestAMacRestartHoldsTheBlocksOfIdleAndSleepingWorkspaces(t *testing.T) {
	r, _ := macToolsRig(t)
	idle := r.block(t, "WS1")
	r.asleep(t, "WS2")
	asleep := r.block(t, "WS2")
	r.slots.releaseAllSamToolsPorts() // what the old process took with it
	if !bindable(idle[0]) || !bindable(asleep[0]) {
		t.Fatal("the ports were not let go")
	}
	next := newSlotManager(r.layout, r.slots.cp, macLauncher{r.launcher, accountLauncher{r.layout}})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); <-next.startSamToolsWatch(ctx); next.releaseAllSamToolsPorts() })
	if err := next.begin(ctx); err != nil { // what the service runs first (run.go)
		t.Fatal(err)
	}
	if !heldByRoot(idle) {
		t.Error("the block of a running workspace with no chat is not held")
	}
	if !heldByRoot(asleep) {
		t.Error("the block of a sleeping workspace is not held")
	}
	if bindable(samToolsProbePort()) {
		t.Error("the guard's own port is not held")
	}
}

func TestTheProgramListeningOnAPortIsReadFromLsof(t *testing.T) {
	if uid, err := listeningUser([]byte("p123\nu5201\nf5\n")); err != nil || uid != 5201 {
		t.Errorf("%d %v", uid, err)
	}
	if _, err := listeningUser(nil); err == nil {
		t.Error("nothing listening was read as someone")
	}
}

// Checks run one at a time, and a request that ends does not end the check it asked for: it would
// read as rules that are missing and close every listener on the machine.
func TestAMacFilterCheckRunsAloneAndOutlivesTheRequest(t *testing.T) {
	r, upstream := macToolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	url := samEntry(t, got)["url"].(string)
	r.launcher.mu.Lock()
	r.launcher.guardTakes = 20 * time.Millisecond
	r.launcher.mu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var checks sync.WaitGroup
	for range 4 {
		checks.Go(func() {
			if err := r.slots.guardSamTools(ctx); err != nil {
				t.Errorf("an ended request failed the check: %v", err)
			}
		})
	}
	checks.Wait()
	r.launcher.mu.Lock()
	overlap, canceled := r.launcher.guardOverlap, r.launcher.guardCanceled
	r.launcher.mu.Unlock()
	if overlap || canceled {
		t.Errorf("checks overlapped: %v; a check saw the request end: %v", overlap, canceled)
	}
	if !answered(url) {
		t.Error("the chat's listener closed")
	}
}

// A port root cannot bind for a reason of its own (here: no such port, as running out of file
// descriptors would be) is not reported as another program's, and a chat that needs it is told why.
func TestAMacPortRootCannotHoldIsNotBlamedOnAnotherProgram(t *testing.T) {
	const bad = 70000
	squat, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer squat.Close()
	used := squat.Addr().(*net.TCPAddr).Port
	block := &portBlock{ports: []int{bad, used}, held: map[int]*heldPort{}}
	taken, failed := block.hold()
	defer block.release()
	if !slices.Equal(taken, []int{used}) || failed == nil || errors.Is(failed, net.ErrClosed) {
		t.Fatalf("taken %v, failed %v", taken, failed)
	}
	l := &samToolsListeners{blocks: map[string]*portBlock{"WS1": block}}
	if _, _, err := l.borrowedConfig("WS1", bad); err == nil || !strings.Contains(err.Error(), "could not be held") {
		t.Fatalf("a chat on the port was told %v", err)
	}
	if _, _, err := l.borrowedConfig("WS1", used); err == nil || !strings.Contains(err.Error(), "another program") {
		t.Fatalf("a chat on the taken port was told %v", err)
	}
}

// One of the guard's ports taken by another program does not stop the check: it tests at another.
func TestAMacCheckGoesOnWhenOneOfItsPortsIsTaken(t *testing.T) {
	squat, err := net.Listen("tcp", loopbackPort(samToolsProbePort()))
	if err != nil {
		t.Fatal("the port is in use on this host:", err)
	}
	defer squat.Close()
	r, upstream := macToolsRig(t)
	_, got := r.deliver(t, "/workspaces/WS1/agent-sessions", sessionBody(upstream.URL+"/mcp"))
	entry := samEntry(t, got)
	if entry == nil {
		t.Fatalf("no SAM tools while one guard port is taken: %v", got)
	}
	r.launcher.mu.Lock()
	probes := slices.Clone(r.launcher.probes)
	r.launcher.mu.Unlock()
	if len(probes) == 0 || probes[len(probes)-1] != samToolsProbePort()+1 {
		t.Fatalf("the filter was checked at %v", probes)
	}
	eventually(t, "the taken guard port is recorded", func() bool {
		found := r.workspaceReports(t, "", "sam_tools_port_taken")
		return len(found) == 1 && strings.Contains(found[0]["message"].(string), "only while it holds none")
	})
}

// When another program listens on a port of every free number, a new workspace still gets one.
func TestAMacWorkspaceStartsWhenEveryFreeNumberHasATakenPort(t *testing.T) {
	var squats []net.Listener
	defer func() {
		for _, s := range squats {
			_ = s.Close()
		}
	}()
	for number := range accountLimit {
		s, err := net.Listen("tcp", loopbackPort(samToolsPortsOf(number)[7]))
		if err != nil {
			t.Fatal("a port is in use on this host:", err)
		}
		squats = append(squats, s)
	}
	r, _ := macToolsRig(t)
	if got := r.block(t, "WS1"); got[0] != samToolsPortsOf(0)[0] {
		t.Fatalf("the workspace has block %v", got)
	}
	eventually(t, "the taken port is recorded", func() bool { return len(r.workspaceReports(t, "WS1", "sam_tools_port_taken")) == 1 })
}

// The check holds again a block it no longer has, a sleeping workspace's too, without anything else
// asking for it.
func TestAMacCheckHoldsASleepingWorkspacesBlockAgain(t *testing.T) {
	r, _ := macToolsRig(t)
	r.asleep(t, "WS2")
	asleep := r.block(t, "WS2")
	r.slots.releaseSamToolsPorts("WS2")
	if !bindable(asleep[0]) {
		t.Fatal("the port was not let go")
	}
	watch(t, r.slots)
	eventually(t, "the sleeping workspace's block is held again", func() bool { return heldByRoot(asleep) })
}
