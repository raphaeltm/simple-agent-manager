package sysinfo

import "runtime"

// AgentInfo holds VM agent process information.
type AgentInfo struct {
	Version    string `json:"version"`
	BuildDate  string `json:"buildDate"`
	GoRuntime  string `json:"goRuntime"`
	Goroutines int    `json:"goroutines"`
	HeapBytes  uint64 `json:"heapBytes"`
	// CPUSeconds is the VM agent's total CPU time since it started; two readings give its CPU use
	// over the interval. RSSBytes is its resident memory now. Both are zero where unsupported.
	CPUSeconds float64 `json:"cpuSeconds"`
	RSSBytes   uint64  `json:"rssBytes"`
}

// collectAgent returns VM agent process info.
func (c *Collector) collectAgent() AgentInfo {
	var memStats runtime.MemStats
	runtime.ReadMemStats(&memStats)
	cpuSeconds, rssBytes := agentProcessUsage()

	return AgentInfo{
		Version:    Version,
		BuildDate:  BuildDate,
		GoRuntime:  GoVersionBuild,
		Goroutines: runtime.NumGoroutine(),
		HeapBytes:  memStats.HeapAlloc,
		CPUSeconds: cpuSeconds,
		RSSBytes:   rssBytes,
	}
}
