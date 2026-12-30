package machine

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/resourcehistory"
)

func TestProcessUsageReadsWhatPsPrints(t *testing.T) {
	parts, err := processUsage("  501   1024   0:01.25\n99999  2048 123:00.50\n")
	if err != nil || len(parts) != 2 {
		t.Fatal(parts, err)
	}
	if one := parts[0]; one.ID != "501" || one.MemoryCurrent != 1<<20 || *one.MemoryWorkingSet != 1<<20 || one.CPUUsageUsec != 1_250_000 || !one.DiskUnmeasured {
		t.Errorf("%+v", one)
	}
	if parts[1].CPUUsageUsec != 7_380_500_000 {
		t.Errorf("two hours and more: %d", parts[1].CPUUsageUsec)
	}
	for _, list := range []string{"501 1024", "501 many 0:01.25", "501 1024 soon"} {
		if parts, err := processUsage(list); err == nil {
			t.Errorf("%q was read as %+v", list, parts)
		}
	}
	if _, err := processUsage("\n"); !errors.Is(err, errNotRunning) {
		t.Errorf("no process: %v", err)
	}
}

func part(id string, cpu, memory uint64) usedPart {
	return usedPart{id, resourcehistory.Counters{CPUUsageUsec: cpu, MemoryCurrent: memory}}
}

func TestTheMeterKeepsWhatEndedProcessesUsed(t *testing.T) {
	var m meter
	for i, step := range []struct {
		parts       []usedPart
		cpu, memory uint64
	}{
		{[]usedPart{part("1", 100, 10)}, 100, 10},
		{[]usedPart{part("1", 150, 10), part("2", 40, 5)}, 190, 15},
		{[]usedPart{part("1", 150, 10)}, 190, 10},
		{[]usedPart{part("1", 160, 10), part("2", 7, 1)}, 207, 11}, // the number is in use again
		{[]usedPart{part("1", 3, 10)}, 210, 10},                    // and here without a gap
	} {
		if got := m.add(step.parts); got.CPUUsageUsec != step.cpu || got.MemoryCurrent != step.memory || *got.MemoryWorkingSet != step.memory {
			t.Errorf("step %d: %+v", i, got)
		}
	}
	if m.total.DiskUnmeasured {
		t.Error("a container's disk is measured")
	}
	if m.add([]usedPart{{"1", resourcehistory.Counters{DiskUnmeasured: true}}}); !m.total.DiskUnmeasured {
		t.Error("the sum hides that the disk was not measured")
	}
	if m.total.MemoryPeak != 15 {
		t.Errorf("peak %d", m.total.MemoryPeak)
	}
}

func TestTheMeterAddsUpEverythingACgroupCounts(t *testing.T) {
	count := func(id string, n uint64) usedPart {
		return usedPart{id, resourcehistory.Counters{CPUUsageUsec: n, IOReadBytes: n * 2, IOWriteBytes: n * 3, OOM: n * 4, OOMKill: n * 5, PidsCurrent: 2}}
	}
	var m meter
	for i, step := range []struct {
		parts        []usedPart
		sum, running uint64
	}{
		{[]usedPart{count("main", 10), count("docker", 5)}, 15, 4},
		{[]usedPart{count("main", 12)}, 17, 2},
		{[]usedPart{count("main", 12), count("docker", 1)}, 18, 4},
		{[]usedPart{count("main", 3), count("docker", 1)}, 21, 4}, // it started again
	} {
		got := m.add(step.parts)
		if got.IOReadBytes != step.sum*2 || got.IOWriteBytes != step.sum*3 || got.OOM != step.sum*4 || got.OOMKill != step.sum*5 || got.PidsCurrent != step.running {
			t.Errorf("step %d: %+v", i, got)
		}
	}
	// A disk counter that alone starts again counts from there.
	if got := m.add([]usedPart{{"main", resourcehistory.Counters{CPUUsageUsec: 4, IOReadBytes: 1, IOWriteBytes: 9, OOM: 12, OOMKill: 15}}}); got.IOReadBytes != 43 || got.IOWriteBytes != 63 {
		t.Errorf("%+v", got)
	}
}

func TestAChatThatCannotBeMeasuredDoesNotHoldUpTheHeartbeat(t *testing.T) {
	was := usageTimeout
	usageTimeout = 50 * time.Millisecond
	t.Cleanup(func() { usageTimeout = was })
	r := newRig(t, &stubLauncher{hangs: "WS1", uses: map[string][]usedPart{"WS2": {part("main", 1, 9)}}})
	for _, id := range []string{"WS1", "WS2"} {
		r.create(t, id)
		r.runs(t, id)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if got := r.slots.memory(ctx); len(got) != 1 || got[0].WorkspaceID != "WS2" || got[0].MemoryUsageBytes != 9 || ctx.Err() != nil {
		t.Errorf("%+v %v", got, ctx.Err())
	}
}

// SAM shows what a machine reports in its heartbeat, and a chat's own agent keeps the history of it.
func TestAMachineReportsWhatEachChatUses(t *testing.T) {
	r := newRig(t, &stubLauncher{})
	for _, id := range []string{"WS1", "WS2"} {
		r.create(t, id)
		r.runs(t, id)
	}
	workingSet := uint64(70)
	inner := part("inner", 30, 100)
	inner.MemoryWorkingSet = &workingSet
	r.launcher.mu.Lock()
	r.launcher.uses = map[string][]usedPart{"WS1": {part("main", 20, 5), inner}, "WS2": {part("x", 1, 9)}}
	r.launcher.mu.Unlock()

	began := time.Now()
	if err := heartbeat(context.Background(), r.slots.cp, r.slots); err != nil {
		t.Fatal(err)
	}
	reported := func() map[string]uint64 {
		t.Helper()
		calls := r.sam.calls("/api/nodes/NODE1/heartbeat")
		var body struct {
			Metrics struct {
				MemoryPercent   *float64
				KeptChats       *int
				WorkspaceMemory []slotMemory
			}
		}
		if err := json.Unmarshal([]byte(calls[len(calls)-1].body), &body); err != nil {
			t.Fatal(err)
		}
		if body.Metrics.MemoryPercent == nil || body.Metrics.KeptChats == nil {
			t.Errorf("the machine's own numbers are gone: %s", calls[len(calls)-1].body)
		}
		found := map[string]uint64{}
		for _, one := range body.Metrics.WorkspaceMemory {
			if at, err := time.Parse(time.RFC3339Nano, one.CollectedAt); err != nil || at.Before(began.Add(-time.Second)) || at.After(time.Now().Add(time.Second)) {
				t.Errorf("collected at %q", one.CollectedAt)
			}
			found[one.WorkspaceID] = one.MemoryUsageBytes
		}
		return found
	}
	if got := reported(); len(got) != 2 || got["WS1"] != 75 || got["WS2"] != 9 {
		t.Errorf("reported %v", got)
	}

	secret := r.slots.get("WS1").Secret
	answer := call(r.broker, http.MethodGet, "/slots/WS1/usage", secret, nil, nil)
	var used resourcehistory.Counters
	if err := json.Unmarshal(answer.Body.Bytes(), &used); err != nil || answer.Code != 200 || used.CPUUsageUsec != 50 || used.MemoryWorkingSet == nil || *used.MemoryWorkingSet != 75 {
		t.Errorf("usage: %d %s", answer.Code, answer.Body)
	}
	for path, refused := range map[string]struct {
		method, token string
		status        int
	}{
		"/slots/WS2/usage":  {http.MethodGet, secret, 401},
		"/slots/WS1/usage":  {http.MethodPost, secret, 403},
		"/slots/NOPE/usage": {http.MethodGet, secret, 404},
	} {
		if got := call(r.broker, refused.method, path, refused.token, nil, nil); got.Code != refused.status {
			t.Errorf("%s %s: %d", refused.method, path, got.Code)
		}
	}

	// One that ended is left out, and does not take the others with it.
	_ = r.launcher.Stop(context.Background(), "WS1")
	if err := heartbeat(context.Background(), r.slots.cp, r.slots); err != nil {
		t.Fatal(err)
	}
	if got := reported(); len(got) != 1 || got["WS2"] != 9 {
		t.Errorf("reported %v", got)
	}
	if answer := call(r.broker, http.MethodGet, "/slots/WS1/usage", secret, nil, nil); answer.Code != 503 {
		t.Errorf("usage of an ended workspace: %d %s", answer.Code, answer.Body)
	}
}

func TestAMacUserWithoutAProcessUsesNothing(t *testing.T) {
	r := newMacRig(t)
	accounts := accountLauncher{r.layout}
	if parts, err := accounts.Usage(context.Background(), "WS1"); !errors.Is(err, errNotRunning) {
		t.Errorf("before it was made: %+v %v", parts, err)
	}
	if _, err := accounts.Prepare(t.Context(), r.layout.SlotDir("WS1")); err != nil {
		t.Fatal(err)
	}
	if parts, err := accounts.Usage(context.Background(), "WS1"); !errors.Is(err, errNotRunning) {
		t.Errorf("%+v %v", parts, err)
	}
}

// A chat's user belongs to the next chat as soon as the first one is deleted.
func TestAMacChatDeletedWhileItIsMeasuredGetsNoOneElsesNumbers(t *testing.T) {
	r := newMacRig(t)
	accounts := accountLauncher{r.layout}
	first, err := accounts.Prepare(t.Context(), r.layout.SlotDir("WS1"))
	if err != nil {
		t.Fatal(err)
	}
	was := listProcesses
	t.Cleanup(func() { listProcesses = was })
	listProcesses = func(_ context.Context, userID int) (string, error) {
		if userID != first.UserID {
			t.Errorf("measured user %d", userID)
		}
		return "501 1024 0:01.00\n", nil
	}
	if parts, err := accounts.Usage(context.Background(), "WS1"); err != nil || len(parts) != 1 {
		t.Fatalf("while it runs: %+v %v", parts, err)
	}
	listed := listProcesses
	listProcesses = func(ctx context.Context, userID int) (string, error) {
		if err := os.Remove(r.layout.SlotDir("WS1")); err != nil {
			t.Error(err)
		}
		if next, err := accounts.Prepare(t.Context(), r.layout.SlotDir("WS2")); err != nil || next.UserID != userID {
			t.Errorf("the next chat: %+v %v", next, err)
		}
		return listed(ctx, userID)
	}
	if parts, err := accounts.Usage(context.Background(), "WS1"); !errors.Is(err, errNotRunning) {
		t.Errorf("the next chat's use was given: %+v %v", parts, err)
	}
}

// The machine's side of tests/fixtures/own-machine-heartbeat-v1.json. The API sends the same document
// through the real heartbeat route, and the web app draws the card of a machine from it.
func TestTheHeartbeatIsTheOneSAMReads(t *testing.T) {
	const mb = 1 << 20
	r := newRig(t, &stubLauncher{})
	for _, id := range []string{"WS1", "WS2"} {
		r.create(t, id)
		r.runs(t, id)
	}
	r.launcher.mu.Lock()
	r.launcher.uses = map[string][]usedPart{
		"WS1": {part("main", 1, 512*mb), part("docker", 1, 1024*mb)}, "WS2": {part("main", 1, 512*mb)},
	}
	r.launcher.mu.Unlock()
	if err := heartbeat(context.Background(), r.slots.cp, r.slots); err != nil {
		t.Fatal(err)
	}
	calls := r.sam.calls("/api/nodes/NODE1/heartbeat")
	fixture, err := os.ReadFile("../../../../tests/fixtures/own-machine-heartbeat-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var got, want map[string]any
	for data, into := range map[string]*map[string]any{calls[len(calls)-1].body: &got, string(fixture): &want} {
		if err := json.Unmarshal([]byte(data), into); err != nil {
			t.Fatal(err)
		}
	}
	// What differs from run to run only has to be there, as the same kind of value.
	same := func(got, want map[string]any, keys ...string) {
		t.Helper()
		for _, key := range keys {
			if reflect.TypeOf(got[key]) != reflect.TypeOf(want[key]) {
				t.Errorf("%s: sent %v, SAM reads %v", key, got[key], want[key])
			}
			got[key] = want[key]
		}
	}
	metrics, wanted := got["metrics"].(map[string]any), want["metrics"].(map[string]any)
	same(got, want, "agentVersion")
	same(metrics, wanted, "cpuLoadAvg1", "memoryPercent", "diskPercent")
	chats, wantedChats := metrics["workspaceMemory"].([]any), wanted["workspaceMemory"].([]any)
	if len(chats) != len(wantedChats) {
		t.Fatalf("sent %v", chats)
	}
	sort.Slice(chats, func(i, j int) bool {
		return chats[i].(map[string]any)["workspaceId"].(string) < chats[j].(map[string]any)["workspaceId"].(string)
	})
	for i := range chats {
		same(chats[i].(map[string]any), wantedChats[i].(map[string]any), "collectedAt")
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("sent %v\nSAM reads %v", got, want)
	}
}

// Docker says that a container which it is about to start again runs, but nothing can be read of it.
func TestAContainerThatWaitsToStartAgainUsesNothing(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	for state, waits := range map[string]bool{"true true": true, "false false": true, "true false": false} {
		script := "#!/bin/sh\necho '" + state + " 0123456789abcdef'\n"
		if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		if _, err := containerUsage(context.Background(), "sam-ws-NONE"); err == nil || errors.Is(err, errNotRunning) != waits {
			t.Errorf("%s: %v", state, err)
		}
	}
}
