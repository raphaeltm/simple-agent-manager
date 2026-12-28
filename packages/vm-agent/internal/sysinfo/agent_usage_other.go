//go:build !linux

package sysinfo

// agentProcessUsage is reported only on Linux; other systems show zero.
func agentProcessUsage() (cpuSeconds float64, rssBytes uint64) { return 0, 0 }
