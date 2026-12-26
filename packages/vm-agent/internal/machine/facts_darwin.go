package machine

import (
	"fmt"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"syscall"

	"github.com/workspace/vm-agent/internal/sysinfo"
)

func sysctl(name string) (string, error) {
	out, err := exec.Command("/usr/sbin/sysctl", "-n", name).Output()
	return strings.TrimSpace(string(out)), err
}

func totalMemoryMB() (int, error) {
	raw, err := sysctl("hw.memsize")
	if err != nil {
		return 0, err
	}
	bytes, err := strconv.ParseUint(raw, 10, 64)
	return int(bytes >> 20), err
}

var freeMemoryPattern = regexp.MustCompile(`free percentage: (\d+)%`)

// quickMetrics is the macOS form of the Linux agent's /proc readings.
func quickMetrics() (*sysinfo.QuickMetrics, error) {
	load, err := sysctl("vm.loadavg") // "{ 1.50 1.40 1.30 }"
	if err != nil {
		return nil, err
	}
	fields := strings.Fields(strings.Trim(load, "{} "))
	if len(fields) == 0 {
		return nil, fmt.Errorf("unexpected vm.loadavg %q", load)
	}
	load1, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return nil, err
	}
	pressure, err := exec.Command("/usr/bin/memory_pressure", "-Q").Output()
	if err != nil {
		return nil, err
	}
	match := freeMemoryPattern.FindSubmatch(pressure)
	if match == nil {
		return nil, fmt.Errorf("unexpected memory_pressure output")
	}
	free, _ := strconv.ParseFloat(string(match[1]), 64)
	var disk syscall.Statfs_t
	if err := syscall.Statfs("/", &disk); err != nil {
		return nil, err
	}
	used := 100 * float64(disk.Blocks-disk.Bavail) / float64(disk.Blocks)
	return &sysinfo.QuickMetrics{CPULoadAvg1: load1, MemoryPercent: 100 - free, DiskPercent: used}, nil
}
