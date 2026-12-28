package machine

// What keeps each slot's SAM tools listeners to that slot must be in force whenever a listener is
// open. In a container that is its network namespace, and there is nothing to check. On a Mac it is
// the packet filter (accounts_sam_tools.go), which another program, the owner or an update of macOS
// can turn off or reload. guardSamTools checks it before a listener opens and on every check of the
// slots (settle, every slotCheckInterval). When it fails, every listener closes and none adds a token
// until it passes again; then the next check opens them again at their addresses.

import (
	"context"
	"log/slog"
	"time"
)

// samToolsReportTimeout bounds telling SAM about a chat that has no SAM tools.
const samToolsReportTimeout = 10 * time.Second

// guardSamTools checks the launcher's guard at a port root holds, if any, and returns its failure.
func (m *slotManager) guardSamTools(ctx context.Context) error {
	l := m.samTools
	l.mu.Lock()
	probe := 0
	for _, block := range l.blocks {
		if probe = block.probe(); probe != 0 {
			break
		}
	}
	l.mu.Unlock()
	err := m.launcher.GuardSamTools(ctx, probe)
	if err != nil {
		l.mu.Lock()
		for workspaceID := range l.slots {
			l.closeLocked(workspaceID)
		}
		l.mu.Unlock()
	}
	if was := l.unguarded.Swap(err != nil); err != nil && !was {
		slog.Error("machine: SAM tools listeners closed: what keeps them to their chat is not in force", "error", err)
		m.reportSamTools("", "sam_tools_filter_missing", "SAM tools are off on this machine until its packet filter rules are back: "+err.Error())
	} else if err == nil && was {
		slog.Info("machine: SAM tools listeners may open again")
		m.reportedSamTools("", "sam_tools_filter_missing", false)
	}
	return err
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
	entry := map[string]any{"level": "warn", "source": "sam-tools", "message": message,
		"timestamp": time.Now().UTC().Format(time.RFC3339), "context": map[string]string{"reason": reason}}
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
