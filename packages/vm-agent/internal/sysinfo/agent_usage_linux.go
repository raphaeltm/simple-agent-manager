//go:build linux

package sysinfo

import (
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// agentProcessUsage returns this process's total CPU time (user plus system, in seconds) and
// resident memory (bytes), so the node's system info shows what the VM agent itself costs, not
// only the host's totals. Zero when the kernel does not answer.
func agentProcessUsage() (cpuSeconds float64, rssBytes uint64) {
	var ru unix.Rusage
	if unix.Getrusage(unix.RUSAGE_SELF, &ru) == nil {
		cpuSeconds = timevalSeconds(ru.Utime) + timevalSeconds(ru.Stime)
	}
	// statm's second field is resident pages; ru.Maxrss would be the peak, not the current size.
	if data, err := os.ReadFile("/proc/self/statm"); err == nil {
		if fields := strings.Fields(string(data)); len(fields) >= 2 {
			if pages, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
				rssBytes = pages * uint64(os.Getpagesize())
			}
		}
	}
	return cpuSeconds, rssBytes
}

func timevalSeconds(tv unix.Timeval) float64 {
	return float64(tv.Sec) + float64(tv.Usec)/1e6
}
