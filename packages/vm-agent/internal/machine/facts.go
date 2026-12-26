package machine

import (
	"os"
	"runtime"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

var collector = sysinfo.NewCollector(sysinfo.CollectorConfig{})

type facts struct {
	Hostname string `json:"hostname"`
	OS       string `json:"os"`
	Arch     string `json:"arch"`
	VCPU     int    `json:"vcpu"`
	MemoryMB int    `json:"memoryMb"`
	DiskGB   int    `json:"diskGb"`
}

func diskPercent() (float64, error) {
	metrics, err := collector.CollectQuick()
	if err != nil {
		return 0, err
	}
	return metrics.DiskPercent, nil
}

func collectFacts() (facts, error) {
	info, err := collector.Collect()
	if err != nil {
		return facts{}, err
	}
	host, _ := os.Hostname()
	return facts{Hostname: host, OS: runtime.GOOS, Arch: runtime.GOARCH, VCPU: runtime.NumCPU(),
		MemoryMB: int(info.Memory.TotalBytes >> 20), DiskGB: int(info.Disk.TotalBytes >> 30)}, nil
}
