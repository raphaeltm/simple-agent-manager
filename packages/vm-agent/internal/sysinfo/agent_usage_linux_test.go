//go:build linux

package sysinfo

import (
	"crypto/sha256"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// The node page and the SAM tools benchmark read the VM agent's own CPU time and memory from the
// system info, so it must report them, and CPU time must grow with work this process does.
func TestCollectAgentReportsTheAgentsOwnCPUAndMemory(t *testing.T) {
	c := NewCollector(CollectorConfig{NoDocker: true})
	before := c.collectAgent()
	if before.RSSBytes == 0 {
		t.Fatal("resident memory not reported")
	}

	sum := sha256.Sum256(nil)
	deadline := time.Now().Add(300 * time.Millisecond)
	for time.Now().Before(deadline) {
		sum = sha256.Sum256(sum[:])
	}
	after := c.collectAgent()
	if after.CPUSeconds <= before.CPUSeconds {
		t.Fatalf("CPU time %v -> %v did not grow after 300ms of work", before.CPUSeconds, after.CPUSeconds)
	}

	data, err := json.Marshal(after)
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{`"cpuSeconds":`, `"rssBytes":`, `"heapBytes":`} {
		if !strings.Contains(string(data), field) {
			t.Fatalf("agent info JSON lacks %s: %s", field, data)
		}
	}
}
