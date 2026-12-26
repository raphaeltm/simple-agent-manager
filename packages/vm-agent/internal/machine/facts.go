package machine

import (
	"os"
	"runtime"
	"syscall"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

// measured is the disk that workspaces are on, which need not be the system's.
var measured = sysinfo.CollectorConfig{DiskMountPath: DefaultRoot, StatFSFunc: statDisk}

// collector answers from memory for a few seconds.
var collector = sysinfo.NewCollector(measured)

func statDisk(path string) (*syscall.Statfs_t, error) {
	var stat syscall.Statfs_t
	if syscall.Statfs(path, &stat) == nil {
		return &stat, nil
	}
	return &stat, syscall.Statfs("/", &stat) // not installed yet
}

type facts struct {
	Hostname string `json:"hostname"`
	OS       string `json:"os"`
	Arch     string `json:"arch"`
	VCPU     int    `json:"vcpu"`
	MemoryMB int    `json:"memoryMb"`
	DiskGB   int    `json:"diskGb"`
}

// diskPercent measures anew each time. With an answer from before its last deletion, the clean-up
// would go on and delete the files of chats that could have stayed.
func diskPercent() (float64, error) {
	metrics, err := sysinfo.NewCollector(measured).CollectQuick()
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
