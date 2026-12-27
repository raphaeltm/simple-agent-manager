package machine

import (
	"context"
	"fmt"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

// measured is the disk that workspaces are on, which need not be the system's.
var measured = sysinfo.CollectorConfig{DiskMountPath: DefaultRoot, StatFSFunc: statDisk, ReadFileFunc: readSystem(),
	NoDocker: runtime.GOOS == "darwin"}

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

// readSystem is how the collector learns about load and memory. It knows the files of Linux; a Mac
// answers the same questions through its own commands. Nil means the files.
func readSystem() func(string) (string, error) {
	if runtime.GOOS != "darwin" {
		return nil
	}
	return func(path string) (string, error) {
		return macSystemFile(path, func(name string, args ...string) (string, error) {
			ctx, cancel := context.WithTimeout(context.Background(), systemQueryTimeout)
			defer cancel()
			return output(ctx, name, args...)
		})
	}
}

const systemQueryTimeout = 10 * time.Second

var (
	freeMemory = regexp.MustCompile(`free percentage: (\d+)%`)
	bootTime   = regexp.MustCompile(`sec = (\d+)`)
)

// macSystemFile writes what a Mac reports the way the Linux file of that name has it.
func macSystemFile(path string, ask func(string, ...string) (string, error)) (string, error) {
	sysctl := func(name string) (string, error) { return ask("/usr/sbin/sysctl", "-n", name) }
	switch path {
	case "/proc/loadavg":
		// Not the Mac's own load average: it counts the hundreds of small helpers a simulator starts
		// and stood at 74 with 8 processors three quarters idle, so SAM refused the next chat. This is
		// the number of processors in use, over about the last minute.
		shares, err := ask("/bin/ps", "-A", "-o", "%cpu=")
		if err != nil {
			return "", err
		}
		busy := 0.0
		for _, share := range strings.Fields(strings.ReplaceAll(shares, ",", ".")) {
			percent, err := strconv.ParseFloat(share, 64)
			if err != nil {
				return "", fmt.Errorf("unexpected output of ps: %w", err)
			}
			busy += percent / 100
		}
		return fmt.Sprintf("%.2f %.2f %.2f", busy, busy, busy), nil
	case "/proc/meminfo":
		size, err := sysctl("hw.memsize")
		if err != nil {
			return "", err
		}
		total, err := strconv.ParseUint(size, 10, 64)
		if err != nil {
			return "", err
		}
		pressure, err := ask("/usr/bin/memory_pressure", "-Q")
		if err != nil {
			return "", err
		}
		match := freeMemory.FindStringSubmatch(pressure)
		if match == nil {
			return "", fmt.Errorf("unexpected output of memory_pressure: %q", pressure)
		}
		free, err := strconv.ParseUint(match[1], 10, 64)
		kb := total / 1024
		return fmt.Sprintf("MemTotal: %d kB\nMemAvailable: %d kB\n", kb, kb*free/100), err
	case "/proc/uptime":
		booted, err := sysctl("kern.boottime")
		if err != nil {
			return "", err
		}
		match := bootTime.FindStringSubmatch(booted)
		if match == nil {
			return "", fmt.Errorf("unexpected kern.boottime %q", booted)
		}
		seconds, err := strconv.ParseInt(match[1], 10, 64)
		return fmt.Sprintf("%.2f 0", time.Since(time.Unix(seconds, 0)).Seconds()), err
	}
	return "", fmt.Errorf("%s: %w", path, os.ErrNotExist)
}
