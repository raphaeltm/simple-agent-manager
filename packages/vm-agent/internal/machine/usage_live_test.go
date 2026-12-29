//go:build integration

package machine

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/resourcehistory"
)

// measuresUsage runs a program of known size in a workspace that otherwise does nothing.
func measuresUsage(t *testing.T, r *rig, id string, in func(id, script string) (string, error)) {
	t.Helper()
	slot := r.slots.get(id)
	ask := func() resourcehistory.Counters {
		t.Helper()
		var used resourcehistory.Counters
		answer := call(r.broker, "GET", "/slots/"+id+"/usage", slot.Secret, nil, nil)
		if err := json.Unmarshal(answer.Body.Bytes(), &used); answer.Code != 200 || err != nil {
			t.Fatalf("usage: %d %s %v", answer.Code, answer.Body, err)
		}
		return used
	}
	idle := ask()
	// Allocation can take seconds on a small machine. Start the measurement interval only once
	// it is resident, and let the parent shell reap Perl before reporting completion.
	if _, err := in(id, `rm -f /tmp/sam-usage-ready /tmp/sam-usage-done
(perl -e '$x = "a" x (300 * 1024 * 1024); open($f, ">", "/tmp/sam-usage-ready") or die $!; close($f); $t = time; while (time - $t < 5) { $y++ } sleep 5'; printf '%s\n' "$?" > /tmp/sam-usage-done) >/dev/null 2>&1 &`); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the memory workload has allocated its text", func() bool {
		_, err := in(id, "test -f /tmp/sam-usage-ready")
		return err == nil
	})
	ready := ask()
	time.Sleep(4 * time.Second)
	busy := ask()
	memory := (int64(*busy.MemoryWorkingSet) - int64(*idle.MemoryWorkingSet)) >> 20
	allocationCPU := time.Duration(ready.CPUUsageUsec-idle.CPUUsageUsec) * time.Microsecond
	processor := time.Duration(busy.CPUUsageUsec-ready.CPUUsageUsec) * time.Microsecond
	t.Logf("idle %d MB in %d processes; allocation/readiness used %s CPU; a resident program of 300 MB observed for 4 s added %d MB and used %s CPU", *idle.MemoryWorkingSet>>20, idle.PidsCurrent, allocationCPU, memory, processor)
	// Perl copies the text once, so it may hold it twice.
	if memory < 280 || memory > 700 || processor < 2*time.Second || processor > 6*time.Second {
		t.Error("that is not what it used")
	}
	eventually(t, "the memory workload exited successfully and was reaped", func() bool {
		answer, err := in(id, "cat /tmp/sam-usage-done")
		return err == nil && strings.TrimSpace(answer) == "0"
	})
	within(t, 7*time.Second, "the ended workload releases at least 250 MiB", func() bool {
		after := ask()
		return *after.MemoryWorkingSet <= *busy.MemoryWorkingSet-250<<20 && after.CPUUsageUsec >= busy.CPUUsageUsec
	})
	if now := r.slots.memory(context.Background()); len(now) != len(r.slots.list()) {
		t.Errorf("the heartbeat has %+v", now)
	}
}
