package machine

// What keeps each slot's SAM tools listeners to that slot must be in force whenever a listener is
// open. In a container that is its network namespace, and there is nothing to check. On a Mac it is
// the packet filter (accounts_sam_tools.go, accounts_sam_tools_guard.go), which another program,
// the owner or an update of macOS can turn off or reload. guardSamTools checks it before a listener opens and on its own timer
// (watchSamTools, every samToolsGuardInterval). When it fails, every listener closes and none adds a
// token until it passes again; then the next check opens them again at their addresses.
//
// Between two checks, rules that something else running as root removed leave the listeners open for
// up to one interval. Only root on the machine can remove them, not a chat; the next check closes them.

import (
	"context"
	"log/slog"
	"time"
)

const (
	// defaultSamToolsGuardInterval is how often the packet filter rules are checked while any slot
	// holds SAM tools ports, and how often a chat's missing listener is tried again.
	defaultSamToolsGuardInterval = 15 * time.Second
	// samToolsGuardIntervalEnv overrides it in the machine service's environment (a Go duration).
	samToolsGuardIntervalEnv = "SAM_TOOLS_FILTER_CHECK_INTERVAL"
)

// samToolsGuardInterval reads the override, keeping the default for a value that is not a positive
// duration.
func samToolsGuardInterval(lookup func(string) string) time.Duration {
	value := lookup(samToolsGuardIntervalEnv)
	if value == "" {
		return defaultSamToolsGuardInterval
	}
	interval, err := time.ParseDuration(value)
	if err != nil || interval <= 0 {
		slog.Warn("machine: SAM tools check interval not used", "env", samToolsGuardIntervalEnv, "value", value, "default", defaultSamToolsGuardInterval)
		return defaultSamToolsGuardInterval
	}
	return interval
}

// watchSamTools checks the rules and reopens missing listeners until ctx ends. Only slots with held
// ports (a Mac) have anything to check; containers keep their listeners to themselves.
func (m *slotManager) watchSamTools(ctx context.Context) {
	logged := false
	for {
		pause(ctx, m.samTools.guardEvery)
		if ctx.Err() != nil {
			return
		}
		m.holdSamToolsBlocks()
		if !m.holdsSamToolsPorts() {
			continue
		}
		if !logged {
			logSamToolsCheckSettings(m.samTools.guardEvery)
			logged = true
		}
		if m.guardSamTools(ctx) == nil {
			m.reopenSamTools(ctx)
		}
	}
}

// startSamToolsWatch starts watchSamTools, once per manager, and returns a channel closed once it
// has ended.
func (m *slotManager) startSamToolsWatch(ctx context.Context) <-chan struct{} {
	l := m.samTools
	l.watchOnce.Do(func() {
		l.watchDone = make(chan struct{})
		go func() {
			defer close(l.watchDone)
			m.watchSamTools(ctx)
		}()
	})
	return l.watchDone
}

// reopenSamTools opens the listeners a running slot's chats should have and do not: after the
// service started, or once a port someone else held is free. A machine removed from SAM has none.
func (m *slotManager) reopenSamTools(ctx context.Context) {
	if m.removed.Load() {
		return
	}
	for _, slot := range m.list() {
		busy := m.busyLock(slot.WorkspaceID)
		if !slot.HandedOver || slot.Deleting || slot.Failure != "" || !busy.TryLock() {
			continue // settle checks it again
		}
		if err := m.ensureSamTools(ctx, slot.WorkspaceID); err != nil {
			slog.Warn("machine: SAM tools listeners of a running slot not reopened yet", "workspaceId", slot.WorkspaceID, "error", err)
		}
		busy.Unlock()
	}
}

// samToolsReportTimeout bounds telling SAM about a chat that has no SAM tools.
const samToolsReportTimeout = 10 * time.Second

// guardSamTools runs the launcher's check, at the guard's own port if root holds it, and returns its
// failure. Checks run one at a time and are not ended by the request that asked for one: the
// launcher bounds its own.
func (m *slotManager) guardSamTools(ctx context.Context) error {
	l := m.samTools
	l.guardMu.Lock()
	defer l.guardMu.Unlock()
	err := m.launcher.GuardSamTools(context.WithoutCancel(ctx), m.holdSamToolsProbe())
	// Marked before the listeners close, so none opens in between.
	was := l.unguarded.Swap(err != nil)
	if err != nil {
		l.mu.Lock()
		for workspaceID := range l.slots {
			l.closeLocked(workspaceID)
		}
		l.mu.Unlock()
	}
	if err != nil && !was {
		slog.Error("machine: SAM tools listeners closed: what keeps them to their chat is not in force", "error", err)
		m.reportSamTools("", "sam_tools_filter_missing", "SAM tools are off on this machine until its packet filter rules are back: "+err.Error())
	} else if err == nil && was {
		slog.Info("machine: SAM tools listeners may open again")
		m.resolveSamTools("", "sam_tools_filter_missing", "the packet filter rules are back; SAM tools listeners open again")
	}
	return err
}

// holdSamToolsProbe holds the guard's own ports, those it can, and returns the first it holds, or 0
// while it holds none (or the launcher has none). Ports someone else holds are recorded, naming who.
func (m *slotManager) holdSamToolsProbe() int {
	ports := m.launcher.SamToolsProbes()
	if len(ports) == 0 {
		return 0
	}
	l := m.samTools
	l.mu.Lock()
	if l.probes == nil {
		l.probes = map[int]*heldPort{}
	}
	var taken []int
	first := 0
	for _, port := range ports {
		if l.probes[port] == nil {
			h, err := holdPort(port)
			if err != nil {
				taken = append(taken, port)
				continue
			}
			l.probes[port] = h
		}
		if first == 0 {
			first = port
		}
	}
	l.mu.Unlock()
	if len(taken) > 0 {
		go m.reportTakenSamToolsPorts(context.Background(), "", taken)
	} else {
		m.resolveTakenSamToolsPorts("")
	}
	return first
}

// holdsSamToolsPorts says whether any slot has held ports, which only a guarded launcher gives.
func (m *slotManager) holdsSamToolsPorts() bool {
	m.samTools.mu.Lock()
	defer m.samTools.mu.Unlock()
	return len(m.samTools.blocks) > 0
}

// reportSamTools records in the node's error log, once until it is cleared, why a chat or the machine
// has no SAM tools: the person sees it there, and SAM keeps it.
func (m *slotManager) reportSamTools(workspaceID, reason, message string) {
	if m.reportedSamTools(workspaceID, reason, true) {
		return
	}
	slog.Warn("machine: SAM tools unavailable", "workspaceId", workspaceID, "reason", reason, "message", message)
	m.postSamTools("warn", workspaceID, map[string]string{"reason": reason}, message)
}

// resolveSamTools records that a reported reason no longer holds, if it was reported.
func (m *slotManager) resolveSamTools(workspaceID, reason, message string) {
	if !m.reportedSamTools(workspaceID, reason, false) {
		return
	}
	slog.Info("machine: SAM tools available again", "workspaceId", workspaceID, "reason", reason)
	m.postSamTools("info", workspaceID, map[string]string{"reason": reason, "resolved": "true"}, message)
}

// postSamTools adds one entry to the node's error log, without waiting for it.
func (m *slotManager) postSamTools(level, workspaceID string, details map[string]string, message string) {
	entry := map[string]any{"level": level, "source": "sam-tools", "message": message,
		"timestamp": time.Now().UTC().Format(time.RFC3339), "context": details}
	reason := details["reason"]
	if workspaceID != "" {
		entry["workspaceId"] = workspaceID
	}
	go func() {
		// Not bound to the caller: the report outlives the call that found the reason.
		ctx, cancel := context.WithTimeout(context.Background(), samToolsReportTimeout)
		defer cancel()
		if err := m.cp.post(ctx, m.cp.nodePath()+"/errors", m.cp.token(), map[string]any{"errors": []any{entry}}, nil); err != nil {
			slog.Warn("machine: SAM tools report not delivered", "workspaceId", workspaceID, "reason", reason, "error", err)
		}
	}()
}

// reportedSamTools marks (or clears) a reason as reported and says whether it already was.
func (m *slotManager) reportedSamTools(workspaceID, reason string, mark bool) bool {
	l := m.samTools
	l.reportMu.Lock()
	defer l.reportMu.Unlock()
	key := workspaceID + "/" + reason
	was := l.reported[key]
	if mark {
		l.reported[key] = true
	} else {
		delete(l.reported, key)
	}
	return was
}

// forgetSamToolsReports clears what was reported for a slot that is gone.
func (m *slotManager) forgetSamToolsReports(workspaceID string) {
	l := m.samTools
	l.reportMu.Lock()
	defer l.reportMu.Unlock()
	for key := range l.reported {
		if len(key) > len(workspaceID) && key[:len(workspaceID)+1] == workspaceID+"/" {
			delete(l.reported, key)
		}
	}
}
