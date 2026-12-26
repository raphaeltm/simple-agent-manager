package machine

import "github.com/workspace/vm-agent/internal/sysinfo"

var collector = sysinfo.NewCollector(sysinfo.CollectorConfig{})

func quickMetrics() (*sysinfo.QuickMetrics, error) { return collector.CollectQuick() }

func totalMemoryMB() (int, error) {
	info, err := collector.Collect()
	if err != nil {
		return 0, err
	}
	return int(info.Memory.TotalBytes >> 20), nil
}
