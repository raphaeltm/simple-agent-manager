package machine

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/resourcehistory"
)

func TestProcessUsageReadsWhatPsPrints(t *testing.T) {
	parts, err := processUsage("  501   1024   0:01.25\n99999  2048 123:00.50\n")
	if err != nil || len(parts) != 2 {
		t.Fatal(parts, err)
	}
	if one := parts[0]; one.ID != "501" || one.MemoryCurrent != 1<<20 || *one.MemoryWorkingSet != 1<<20 || one.CPUUsageUsec != 1_250_000 {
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
	if m.total.MemoryPeak != 15 {
		t.Errorf("peak %d", m.total.MemoryPeak)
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
	if _, err := accounts.Prepare(r.layout.SlotDir("WS1")); err != nil {
		t.Fatal(err)
	}
	if parts, err := accounts.Usage(context.Background(), "WS1"); !errors.Is(err, errNotRunning) {
		t.Errorf("%+v %v", parts, err)
	}
}
