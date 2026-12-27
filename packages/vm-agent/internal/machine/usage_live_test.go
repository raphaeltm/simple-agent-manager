//go:build integration

package machine

import (
	"context"
	"encoding/json"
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
	if _, err := in(id, `(perl -e '$x = "a" x (300 * 1024 * 1024); $t = time; while (time - $t < 5) { $y++ } sleep 5' >/dev/null 2>&1 &) ; sleep 4`); err != nil {
		t.Fatal(err)
	}
	busy := ask()
	memory := (int64(*busy.MemoryWorkingSet) - int64(*idle.MemoryWorkingSet)) >> 20
	processor := time.Duration(busy.CPUUsageUsec-idle.CPUUsageUsec) * time.Microsecond
	t.Logf("idle %d MB in %d processes; a program of 300 MB that ran for 4 s added %d MB and %s", *idle.MemoryWorkingSet>>20, idle.PidsCurrent, memory, processor)
	// Perl copies the text once, so it may hold it twice.
	if memory < 280 || memory > 700 || processor < 2*time.Second || processor > 6*time.Second {
		t.Error("that is not what it used")
	}
	time.Sleep(7 * time.Second)
	if after := ask(); *after.MemoryWorkingSet > *busy.MemoryWorkingSet-250<<20 || after.CPUUsageUsec < busy.CPUUsageUsec {
		t.Errorf("after it ended: %+v", after)
	}
	if now := r.slots.memory(context.Background()); len(now) != len(r.slots.list()) {
		t.Errorf("the heartbeat has %+v", now)
	}
}
