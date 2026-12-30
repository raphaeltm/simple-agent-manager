package resourcehistory

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func (c *Collector) resolveCgroupPath(ctx context.Context) (string, string, error) {
	if c.cfg.ContainerID == nil {
		return "", "", errors.New("container resolver unavailable")
	}
	containerID, err := c.cfg.ContainerID(ctx)
	if err != nil {
		return "", "", err
	}
	containerID = strings.TrimSpace(containerID)
	if containerID == "" {
		return "", "", errors.New("container id unavailable")
	}
	path, err := ResolveCgroupPath(ctx, c.cfg.CgroupRoot, c.cfg.ProcRoot, containerID)
	return path, containerID, err
}

type errCgroupPathFound struct{ path string }

func (e errCgroupPathFound) Error() string { return e.path }

func normalizeCgroupRoots(cgroupRoot, procRoot string) (string, string) {
	cgroupRoot = strings.TrimSpace(cgroupRoot)
	if cgroupRoot == "" {
		cgroupRoot = "/sys/fs/cgroup"
	}
	procRoot = strings.TrimSpace(procRoot)
	if procRoot == "" {
		procRoot = "/proc"
	}
	return cgroupRoot, procRoot
}

func shortContainerID(containerID string) string {
	if len(containerID) <= 12 {
		return containerID
	}
	return containerID[:12]
}

func cgroupPathCandidates(cgroupRoot, containerID, shortID string) []string {
	return []string{
		filepath.Join(cgroupRoot, "docker", containerID),
		filepath.Join(cgroupRoot, "docker", shortID),
		filepath.Join(cgroupRoot, "system.slice", "docker-"+containerID+".scope"),
		filepath.Join(cgroupRoot, "system.slice", "docker-"+shortID+".scope"),
	}
}

// userDaemonCgroupPathCandidates finds a container of a user-owned (rootless) Docker daemon. With
// the systemd cgroup driver its scopes live under the owning user's manager, at
// user.slice/user-<uid>.slice/user@<uid>.service/user.slice/docker-<id>.scope, which the bounded
// walk below can fail to reach: it visits system.slice first and stops after a fixed number of
// entries. One glob per ID reaches it directly. Only hex IDs are globbed, so an ID cannot carry
// a pattern.
func userDaemonCgroupPathCandidates(cgroupRoot, containerID, shortID string) []string {
	var out []string
	for _, id := range []string{containerID, shortID} {
		if !isHexContainerID(id) {
			continue
		}
		pattern := filepath.Join(cgroupRoot, "user.slice", "user-*.slice", "user@*.service", "user.slice", "docker-"+id+"*.scope")
		matches, err := filepath.Glob(pattern)
		if err != nil {
			continue
		}
		out = append(out, matches...)
	}
	return out
}

func isHexContainerID(id string) bool {
	if id == "" {
		return false
	}
	for _, r := range id {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') {
			return false
		}
	}
	return true
}

func firstExistingCgroupPath(candidates []string) string {
	for _, p := range candidates {
		if hasCgroupFiles(p) {
			return p
		}
	}
	return ""
}

func walkCgroupPath(ctx context.Context, cgroupRoot, containerID, shortID string) (string, error) {
	visited := 0
	walkErr := filepath.WalkDir(cgroupRoot, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		visited++
		if visited > 5000 {
			return filepath.SkipAll
		}
		if !d.IsDir() {
			return nil
		}
		if cgroupEntryMatches(d.Name(), containerID, shortID) && hasCgroupFiles(p) {
			return errCgroupPathFound{path: p}
		}
		return nil
	})
	var found errCgroupPathFound
	if errors.As(walkErr, &found) {
		return found.path, nil
	}
	if walkErr != nil && !errors.Is(walkErr, filepath.SkipAll) {
		return "", walkErr
	}
	return "", nil
}

func cgroupEntryMatches(name, containerID, shortID string) bool {
	return strings.Contains(name, containerID) || strings.Contains(name, shortID)
}

func ResolveCgroupPath(ctx context.Context, cgroupRoot, procRoot, containerID string) (string, error) {
	cgroupRoot, _ = normalizeCgroupRoots(cgroupRoot, procRoot)
	shortID := shortContainerID(containerID)
	if path := firstExistingCgroupPath(cgroupPathCandidates(cgroupRoot, containerID, shortID)); path != "" {
		return path, nil
	}
	if path := firstExistingCgroupPath(userDaemonCgroupPathCandidates(cgroupRoot, containerID, shortID)); path != "" {
		return path, nil
	}
	if path, err := walkCgroupPath(ctx, cgroupRoot, containerID, shortID); path != "" || err != nil {
		return path, err
	}
	return "", fmt.Errorf("cgroup v2 path not found for container %s", shortID)
}

func hasCgroupFiles(path string) bool {
	if path == "" {
		return false
	}
	if _, err := os.Stat(filepath.Join(path, "cpu.stat")); err != nil {
		return false
	}
	if _, err := os.Stat(filepath.Join(path, "memory.current")); err != nil {
		return false
	}
	return true
}

func ReadCgroupCounters(path string) (Counters, error) {
	var out Counters
	cpu, err := readKeyedUintFile(filepath.Join(path, "cpu.stat"))
	if err != nil {
		return out, err
	}
	out.CPUUsageUsec = cpu["usage_usec"]
	if out.MemoryCurrent, err = readUintFile(filepath.Join(path, "memory.current")); err != nil {
		return Counters{}, err
	}
	out.MemoryPeak, _ = readUintFile(filepath.Join(path, "memory.peak"))
	if inactiveFile, statErr := readInactiveFile(filepath.Join(path, "memory.stat")); statErr == nil {
		workingSet := out.MemoryCurrent
		if inactiveFile < workingSet {
			workingSet -= inactiveFile
		} else {
			workingSet = 0
		}
		out.MemoryWorkingSet = &workingSet
	}
	ioStats, _ := readIOStat(filepath.Join(path, "io.stat"))
	out.IOReadBytes = ioStats[0]
	out.IOWriteBytes = ioStats[1]
	events, _ := readKeyedUintFile(filepath.Join(path, "memory.events"))
	out.OOM = events["oom"]
	out.OOMKill = events["oom_kill"]
	out.PidsCurrent, _ = readUintFile(filepath.Join(path, "pids.current"))
	return out, nil
}

func readUintFile(path string) (uint64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	return strconv.ParseUint(strings.TrimSpace(string(data)), 10, 64)
}

func readKeyedUintFile(path string) (map[string]uint64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	result := map[string]uint64{}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 {
			continue
		}
		value, err := strconv.ParseUint(fields[1], 10, 64)
		if err == nil {
			result[fields[0]] = value
		}
	}
	return result, nil
}

func readInactiveFile(path string) (uint64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || fields[0] != "inactive_file" {
			continue
		}
		if len(fields) != 2 {
			return 0, fmt.Errorf("invalid inactive_file entry in %s", path)
		}
		value, parseErr := strconv.ParseUint(fields[1], 10, 64)
		if parseErr != nil {
			return 0, fmt.Errorf("parse inactive_file in %s: %w", path, parseErr)
		}
		return value, nil
	}
	return 0, fmt.Errorf("inactive_file missing from %s", path)
}

func readIOStat(path string) ([2]uint64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return [2]uint64{}, err
	}
	var totals [2]uint64
	for _, line := range strings.Split(string(data), "\n") {
		for _, field := range strings.Fields(line) {
			parts := strings.SplitN(field, "=", 2)
			if len(parts) != 2 {
				continue
			}
			value, err := strconv.ParseUint(parts[1], 10, 64)
			if err != nil {
				continue
			}
			switch parts[0] {
			case "rbytes":
				totals[0] += value
			case "wbytes":
				totals[1] += value
			}
		}
	}
	return totals, nil
}
