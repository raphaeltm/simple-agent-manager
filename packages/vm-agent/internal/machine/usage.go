package machine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/workspace/vm-agent/internal/resourcehistory"
)

// A machine that takes longer to say what a slot uses is too busy to be asked. Tests shorten it.
var usageTimeout = 5 * time.Second

var errNotRunning = errors.New("this workspace does not run")

// usedPart is what one container, or one process, of a slot uses.
type usedPart struct {
	ID string
	resourcehistory.Counters
}

// meter adds up what the parts of a slot have used. A part that ended no longer says so, and its use
// must not disappear from the sum.
type meter struct {
	mu    sync.Mutex // held while measuring too: an older answer must not follow a newer one
	parts map[string]resourcehistory.Counters
	total resourcehistory.Counters
}

func (m *meter) add(parts []usedPart) resourcehistory.Counters {
	now := make(map[string]resourcehistory.Counters, len(parts))
	var memory, workingSet, peak, processes uint64
	for _, part := range parts {
		was := m.parts[part.ID]
		if part.CPUUsageUsec < was.CPUUsageUsec {
			was = resourcehistory.Counters{} // it started again, or another one has its number now
		}
		m.total.CPUUsageUsec += part.CPUUsageUsec - was.CPUUsageUsec
		m.total.IOReadBytes += grown(part.IOReadBytes, was.IOReadBytes)
		m.total.IOWriteBytes += grown(part.IOWriteBytes, was.IOWriteBytes)
		m.total.OOM += grown(part.OOM, was.OOM)
		m.total.OOMKill += grown(part.OOMKill, was.OOMKill)
		memory += part.MemoryCurrent
		peak += part.MemoryPeak
		processes += part.PidsCurrent
		if part.MemoryWorkingSet != nil {
			workingSet += *part.MemoryWorkingSet
		} else {
			workingSet += part.MemoryCurrent
		}
		m.total.DiskUnmeasured = m.total.DiskUnmeasured || part.DiskUnmeasured
		now[part.ID] = part.Counters
	}
	m.parts = now
	m.total.MemoryCurrent, m.total.MemoryWorkingSet, m.total.PidsCurrent = memory, &workingSet, processes
	m.total.MemoryPeak = max(m.total.MemoryPeak, peak, memory)
	return m.total
}

func grown(now, was uint64) uint64 {
	if now < was {
		return now
	}
	return now - was
}

// usage measures a slot. Its processor time counts from when the service first measured it.
func (m *slotManager) usage(ctx context.Context, workspaceID string) (resourcehistory.Counters, error) {
	m.mu.Lock()
	counting := m.meters[workspaceID]
	if counting == nil && m.slots[workspaceID] != nil {
		counting = &meter{}
		m.meters[workspaceID] = counting
	}
	m.mu.Unlock()
	if counting == nil {
		return resourcehistory.Counters{}, errNotRunning
	}
	ctx, cancel := context.WithTimeout(ctx, usageTimeout)
	defer cancel()
	counting.mu.Lock()
	defer counting.mu.Unlock()
	parts, err := m.launcher.Usage(ctx, workspaceID)
	if err != nil {
		return resourcehistory.Counters{}, err
	}
	return counting.add(parts), nil
}

// slotMemory is what SAM shows as the memory a chat uses now, as a rented machine reports it.
type slotMemory struct {
	WorkspaceID      string `json:"workspaceId"`
	MemoryUsageBytes uint64 `json:"memoryUsageBytes"`
	CollectedAt      string `json:"collectedAt"`
}

// memory leaves out a slot that could not be measured: SAM then says that it does not know.
func (m *slotManager) memory(ctx context.Context) []slotMemory {
	slots := m.list()
	found := make([]*slotMemory, len(slots))
	var all sync.WaitGroup
	for i, slot := range slots {
		all.Go(func() {
			used, err := m.usage(ctx, slot.WorkspaceID)
			if err != nil {
				if !errors.Is(err, errNotRunning) {
					slog.Warn("machine: a workspace could not be measured", "workspaceId", slot.WorkspaceID, "error", err)
				}
				return
			}
			found[i] = &slotMemory{slot.WorkspaceID, *used.MemoryWorkingSet, time.Now().UTC().Format(time.RFC3339Nano)}
		})
	}
	all.Wait()
	measured := []slotMemory{}
	for _, one := range found {
		if one != nil {
			measured = append(measured, *one)
		}
	}
	return measured
}

// slotCgroups is where Linux accounts for each container of a slot, by the container's name. A
// container that was made again has another place, and reading the old one then fails.
var slotCgroups sync.Map

// Usage counts what the workspace's own containers use too: they run in the second container or in
// the service of the chat's own Docker.
func (c containerLauncher) Usage(ctx context.Context, workspaceID string) ([]usedPart, error) {
	workspace, err := containerUsage(ctx, slotContainer(workspaceID))
	if err != nil {
		return nil, err
	}
	parts := []usedPart{workspace}
	first, err := c.layout.slotChatIDs(workspaceID)
	if err != nil {
		return nil, err
	}
	var inner usedPart
	if first != 0 {
		inner, err = chatDockerUsage(workspaceID)
	} else {
		inner, err = containerUsage(ctx, innerDocker(workspaceID))
	}
	switch {
	case err == nil:
		parts = append(parts, inner)
	case !errors.Is(err, errNotRunning): // Docker starts an ended one again by itself
		return nil, err
	}
	return parts, nil
}

func containerUsage(ctx context.Context, name string) (usedPart, error) {
	if path, ok := slotCgroups.Load(name); ok {
		if used, err := resourcehistory.ReadCgroupCounters(path.(string)); err == nil {
			return usedPart{path.(string), used}, nil
		}
		slotCgroups.Delete(name)
	}
	out, err := output(ctx, "docker", "inspect", "--type", "container", "--format", "{{.State.Running}} {{.State.Restarting}} {{.Id}}", name)
	if err != nil {
		if isMissing(err) {
			return usedPart{}, errNotRunning
		}
		return usedPart{}, err
	}
	// Docker also calls a container running while it waits to start it again. It has no processes then.
	id, running := strings.CutPrefix(out, "true false ")
	if !running {
		return usedPart{}, errNotRunning
	}
	path, err := resourcehistory.ResolveCgroupPath(ctx, "", "", id)
	if err != nil {
		return usedPart{}, err
	}
	used, err := resourcehistory.ReadCgroupCounters(path)
	if err != nil {
		return usedPart{}, err
	}
	slotCgroups.Store(name, path)
	return usedPart{path, used}, nil
}

var listProcesses = func(ctx context.Context, userID int) (string, error) {
	return output(ctx, "/bin/ps", "-U", strconv.Itoa(userID), "-o", "pid=,rss=,time=")
}

// Usage adds up the processes of the chat's user, because macOS keeps no account of a group of them.
// One that starts and ends between two measurements is missed, and memory that processes share counts
// for each of them. macOS shows nobody but root how much another user's processes read and write, and
// only one process at a time, so that is left out.
func (a accountLauncher) Usage(ctx context.Context, workspaceID string) ([]usedPart, error) {
	number, err := a.number(a.layout.SlotDir(workspaceID))
	if errors.Is(err, os.ErrNotExist) {
		return nil, errNotRunning // it is still being made
	}
	if err != nil {
		return nil, err
	}
	out, err := listProcesses(ctx, firstUserID+number)
	if again, changed := a.number(a.layout.SlotDir(workspaceID)); changed != nil || again != number {
		return nil, errNotRunning // it was deleted meanwhile, and another chat may have its user now
	}
	var ended *exec.ExitError
	if errors.As(err, &ended) && ended.ExitCode() == 1 && len(ended.Stderr) == 0 {
		return nil, errNotRunning // the user has no process
	}
	if err != nil {
		return nil, err
	}
	return processUsage(out)
}

// processUsage reads lines such as "501  1234  12:34.56": number, kilobytes, and minutes of processor time.
func processUsage(list string) ([]usedPart, error) {
	var parts []usedPart
	for line := range strings.Lines(list) {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if len(fields) != 3 {
			return nil, fmt.Errorf("unexpected output of ps: %q", line)
		}
		kilobytes, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			return nil, fmt.Errorf("unexpected output of ps: %w", err)
		}
		seconds := 0.0
		for unit := range slices.Values(strings.Split(strings.ReplaceAll(fields[2], ",", "."), ":")) {
			value, err := strconv.ParseFloat(unit, 64)
			if err != nil {
				return nil, fmt.Errorf("unexpected output of ps: %w", err)
			}
			seconds = seconds*60 + value
		}
		bytes := kilobytes << 10
		parts = append(parts, usedPart{fields[0], resourcehistory.Counters{PidsCurrent: 1, DiskUnmeasured: true,
			MemoryCurrent: bytes, MemoryWorkingSet: &bytes, CPUUsageUsec: uint64(math.Round(seconds * 1e6))}})
	}
	if len(parts) == 0 {
		return nil, errNotRunning
	}
	return parts, nil
}
