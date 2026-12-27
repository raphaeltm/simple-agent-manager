package resourcehistory

import "context"

// Counters is what a workspace uses at one moment. CPU and IO only grow while it runs.
type Counters struct {
	CPUUsageUsec     uint64  `json:"cpuUsageUsec"`
	MemoryCurrent    uint64  `json:"memoryCurrent"`
	MemoryPeak       uint64  `json:"memoryPeak"`
	MemoryWorkingSet *uint64 `json:"memoryWorkingSet,omitempty"`
	IOReadBytes      uint64  `json:"ioReadBytes"`
	IOWriteBytes     uint64  `json:"ioWriteBytes"`
	OOM              uint64  `json:"oom"`
	OOMKill          uint64  `json:"oomKill"`
	PidsCurrent      uint64  `json:"pidsCurrent"`
}

// readCounters measures the workspace, and keeps the reason when that is not possible for the chunk's
// completeness.
func (c *Collector) readCounters(ctx context.Context) (Counters, error) {
	read := c.cfg.ReadCounters
	if read == nil {
		read = c.readCgroup
	}
	counters, err := read(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.cgroupErr = ""
	if err != nil {
		c.cgroupErr = err.Error()
	}
	return counters, err
}

// readCgroup looks for the container's cgroup once, and again after it could not be read.
func (c *Collector) readCgroup(ctx context.Context) (Counters, error) {
	c.mu.Lock()
	path := c.cgroupPath
	c.mu.Unlock()
	if path == "" {
		var err error
		if path, err = c.resolveCgroupPath(ctx); err != nil {
			return Counters{}, err
		}
	}
	counters, err := ReadCgroupCounters(path)
	if err != nil {
		path = ""
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.cgroupPath = path
	return counters, err
}
