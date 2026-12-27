package machine

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

const (
	toolReportInterval = time.Hour
	toolReportTimeout  = 30 * time.Second
	toolWatchInterval  = 2 * time.Second
	// New chats wait for an update, but not for one that hangs.
	toolUpdateHoldsChats = 30 * time.Minute
	toolUpdateUnit       = "sam-tool-update"
	// updateToolCommand is how the service runs an update as a unit of its own.
	updateToolCommand = "update-tool"
)

// requestedUpdate is what SAM passes on when this machine's owner confirmed an update. It holds a
// name from toolUpdaters and nothing about how to do it.
type requestedUpdate struct {
	ID   string `json:"id"`
	Tool string `json:"tool"`
}

// updateRecord is an update that this machine took. It stays until SAM has heard how it ended.
type updateRecord struct {
	requestedUpdate
	StartedAt time.Time `json:"startedAt"`
	// Result is set here only when the update never ran. Otherwise the update writes its own file.
	Result *toolResult `json:"result,omitempty"`
}

func (l Layout) updateRecord() string { return filepath.Join(l.State(), "tool-update.json") }
func (l Layout) updateResult() string { return filepath.Join(l.State(), "tool-update-result.json") }

// toolKeeper knows the tools of this machine's owner, and updates one when they ask for it.
type toolKeeper struct {
	host hostTools
	// start and running are about the unit that does an update. A test sets its own.
	start   func(ctx context.Context, layout Layout, tool string) error
	running func(ctx context.Context) bool
	every   time.Duration

	mu       sync.Mutex
	last     []toolReport
	lastRead time.Time
}

func newToolKeeper() *toolKeeper {
	return &toolKeeper{host: newHostTools(), start: startToolUpdate, running: toolUpdateRuns, every: toolWatchInterval}
}

// startToolUpdate runs the update apart from this service. An update of SAM, or a restart of the
// service, would otherwise stop the package manager in the middle of its work.
func startToolUpdate(ctx context.Context, layout Layout, tool string) error {
	return command(ctx, "systemd-run", "--quiet", "--collect", "--unit", toolUpdateUnit,
		layout.Binary(), "machine", updateToolCommand, tool)
}

func toolUpdateRuns(ctx context.Context) bool {
	return command(ctx, "systemctl", "is-active", "--quiet", toolUpdateUnit) == nil
}

// updateTool is what that unit runs.
func updateTool(ctx context.Context, layout Layout, host hostTools, tool string) error {
	update := toolUpdaters[host.system][tool]
	if update == nil {
		return fmt.Errorf("SAM has no update for %q on this machine", tool)
	}
	return writeJSONFile(layout.updateResult(), update(host, ctx))
}

// report returns the tools of this machine, or nil if they are not known. It asks them once in a while.
func (k *toolKeeper) report(ctx context.Context) []toolReport {
	k.mu.Lock()
	defer k.mu.Unlock()
	if time.Since(k.lastRead) < toolReportInterval {
		return k.last
	}
	ctx, cancel := context.WithTimeout(ctx, toolReportTimeout)
	defer cancel()
	tools, err := k.host.report(ctx)
	if err != nil {
		slog.Warn("machine: versions of tools unknown", "error", err)
		return k.last
	}
	k.last, k.lastRead = tools, time.Now()
	return tools
}

func (k *toolKeeper) forgetReport() {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.lastRead = time.Time{}
}

// holdStarts keeps workspaces from starting until release is called. It fails while one is starting,
// because that needs Docker, or while another update runs.
func (m *slotManager) holdStarts() (release func(), ok bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.starting) > 0 || m.held != nil {
		return nil, false
	}
	held := make(chan struct{})
	m.held = held
	return sync.OnceFunc(func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		m.held = nil
		close(held)
	}), true
}

// startsHeld returns what a start has to wait for, or nil.
func (m *slotManager) startsHeld() <-chan struct{} {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.held
}

// takeToolUpdate accepts an update that this machine's owner asked for. SAM hands each one out once,
// so nothing happens here before it has confirmed that this machine may have it.
func (m *slotManager) takeToolUpdate(ctx context.Context, wants *requestedUpdate) {
	if wants == nil || validWorkspaceID(wants.ID) != nil || exists(m.layout.updateRecord()) {
		return
	}
	release, ok := m.holdStarts()
	if !ok {
		return // SAM offers it again
	}
	record := updateRecord{requestedUpdate: *wants, StartedAt: time.Now().UTC()}
	err := m.cp.toolUpdate(ctx, record.ID, "start", struct{}{})
	var refused *statusError
	if errors.As(err, &refused) {
		slog.Warn("machine: SAM took a requested update back", "tool", wants.Tool, "error", err)
		release()
		return
	}
	switch {
	case err != nil: // SAM may believe that it runs
		slog.Error("machine: requested update not started, SAM did not answer", "tool", wants.Tool, "error", err)
		record.Result = &toolResult{Status: toolFailed, Problem: problemInterrupted}
	case toolUpdaters[m.tools.host.system][wants.Tool] == nil:
		slog.Error("machine: SAM asked for an update that this version does not have", "tool", wants.Tool)
		record.Result = &toolResult{Status: toolFailed, Problem: problemUnknownTool}
	}
	// The record comes first: after a power cut SAM must still hear about this update.
	_ = os.Remove(m.layout.updateResult())
	if err := writeJSONFile(m.layout.updateRecord(), record); err != nil {
		slog.Error("machine: update not recorded, so it does not run", "error", err)
		record.Result = &toolResult{Status: toolFailed, Problem: problemInterrupted}
	}
	if record.Result == nil {
		slog.Info("machine: its owner asked for an update", "tool", wants.Tool, "id", wants.ID)
		if err := m.tools.start(ctx, m.layout, wants.Tool); err != nil {
			slog.Error("machine: update not started", "tool", wants.Tool, "error", err)
			record.Result = &toolResult{Status: toolFailed, Problem: problemInterrupted}
		}
	}
	go m.finishToolUpdate(ctx, record, release)
}

// resumeToolUpdate goes on with an update that was under way when this service last ended.
func (m *slotManager) resumeToolUpdate(ctx context.Context) {
	var record updateRecord
	err := readJSON(m.layout.updateRecord(), &record)
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	if err != nil || validWorkspaceID(record.ID) != nil {
		slog.Error("machine: record of an update unreadable", "error", err)
		_ = os.Remove(m.layout.updateRecord())
		return
	}
	if release, ok := m.holdStarts(); ok {
		go m.finishToolUpdate(ctx, record, release)
	}
}

// finishToolUpdate waits until the update has ended, lets workspaces start again, and tells SAM.
func (m *slotManager) finishToolUpdate(ctx context.Context, record updateRecord, release func()) {
	defer release()
	for record.Result == nil {
		if !m.tools.running(ctx) {
			record.Result = m.readToolResult(ctx)
			break
		}
		if time.Since(record.StartedAt) > toolUpdateHoldsChats {
			release()
		}
		if pause(ctx, m.tools.every); ctx.Err() != nil {
			return // the next service goes on
		}
	}
	if ctx.Err() != nil {
		return
	}
	release()
	m.tools.forgetReport()
	for delay := time.Second; ctx.Err() == nil; delay = min(2*delay, time.Minute) {
		err := m.cp.toolUpdate(ctx, record.ID, "finish", record.Result)
		var refused *statusError
		if err == nil || (errors.As(err, &refused) && slices.Contains([]int{400, 401, 404, 409, 410}, refused.status)) {
			slog.Info("machine: update ended", "tool", record.Tool, "status", record.Result.Status, "problem", record.Result.Problem, "error", err)
			if err := os.Remove(m.layout.updateRecord()); err != nil && !errors.Is(err, os.ErrNotExist) {
				slog.Error("machine: record of an update not deleted", "error", err)
			}
			return
		}
		slog.Warn("machine: SAM does not know yet how the update ended", "error", err)
		pause(ctx, delay)
	}
}

func (m *slotManager) readToolResult(ctx context.Context) *toolResult {
	var result toolResult
	if err := readJSON(m.layout.updateResult(), &result); err == nil && result.Status != "" {
		return &result
	}
	// It was cut off, for example by a restart of the machine.
	result = toolResult{Status: toolFailed, Problem: problemInterrupted}
	if m.tools.host.system == "linux" {
		result.To, _ = m.tools.host.dockerVersion(ctx)
	}
	return &result
}

// toolUpdate tells SAM that this machine takes an update, or how it ended.
func (c *controlPlane) toolUpdate(ctx context.Context, id, step string, body any) error {
	path := "/api/machines/" + url.PathEscape(c.id.NodeID) + "/tool-updates/" + url.PathEscape(id) + "/" + step
	return c.post(ctx, path, c.id.MachineKey, body, nil)
}
