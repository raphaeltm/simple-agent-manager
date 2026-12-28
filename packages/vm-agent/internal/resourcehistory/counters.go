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
	// DiskUnmeasured says that the IO numbers are 0 because nothing can tell (a Mac), not because
	// nothing was read or written.
	DiskUnmeasured bool `json:"diskUnmeasured,omitempty"`
	// Kept local. Only deltas, never process or interface identifiers, go into uploads.
	network networkReading
}

func (c *Collector) readCounters(ctx context.Context) (Counters, error) {
	if c.cfg.ReadCounters == nil {
		return c.readCgroup(ctx)
	}
	counters, err := c.cfg.ReadCounters(ctx)
	if err == nil && c.cfg.OwnNetwork {
		// The rootless Docker helper shares this slot's network. Count it once here.
		counters.network = readInterfaces(c.cfg.ProcRoot, "self")
	}
	return counters, err
}

// readCgroup looks for the container's cgroup once, and again after it could not be read.
func (c *Collector) readCgroup(ctx context.Context) (Counters, error) {
	c.mu.Lock()
	path := c.cgroupPath
	target := c.network
	// A temporary Docker inspection failure must not blind a whole session.
	// Retry at most once per chunk, without launching a process each sample.
	startChunk := len(c.samples) == 0
	c.mu.Unlock()
	if path == "" {
		var err error
		var id string
		if path, id, err = c.resolveCgroupPath(ctx); err != nil {
			return Counters{}, err
		}
		target = c.discoverNetwork(ctx, id)
	} else if startChunk && target.retryID != "" {
		target = c.discoverNetwork(ctx, target.retryID)
	}
	counters, err := ReadCgroupCounters(path)
	if err != nil {
		path = ""
	} else if target.pid != "" {
		var current bool
		counters.network, current = target.read(c.cfg.ProcRoot)
		if !current {
			path = "" // The container restarted. Rediscover before the next sample.
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.cgroupPath = path
	c.network = target
	return counters, err
}
