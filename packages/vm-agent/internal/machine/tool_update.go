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
	toolReportInterval = 10 * time.Minute
	toolReportTimeout  = 30 * time.Second
	toolWatchInterval  = 2 * time.Second
	// A request expires meanwhile, and SAM then says so.
	toolUpdateWaitsForSlots = 5 * time.Minute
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
	// Signature opens the lock of this machine, if it has one (openLock).
	Signature *lockSignature `json:"signature,omitempty"`
}

// updateRecord is an update that this machine took. It stays until SAM has heard how it ended.
type updateRecord struct {
	requestedUpdate
	StartedAt time.Time `json:"startedAt"`
	// Result is set here only as long as the update has not begun. Then it writes its own file.
	Result *toolResult `json:"result,omitempty"`
}

func (l Layout) updateRecord() string { return filepath.Join(l.State(), "tool-update.json") }
func (l Layout) updateResult() string { return filepath.Join(l.State(), "tool-update-result.json") }

// toolKeeper knows the tools of this machine's owner, and updates one when they ask for it.
type toolKeeper struct {
	layout Layout
	host   hostTools
	// start and running are about the unit that does an update. A test sets its own.
	start   func(ctx context.Context, layout Layout, tool string) error
	running func(ctx context.Context) bool
	every   time.Duration

	mu       sync.Mutex
	last     []toolReport
	lastRead time.Time
}

func newToolKeeper(layout Layout) *toolKeeper {
	k := &toolKeeper{layout: layout, host: newHostTools(), start: startToolUpdate, running: toolUpdateRuns, every: toolWatchInterval}
	if k.host.system == "darwin" {
		k.start = func(_ context.Context, layout Layout, tool string) error { return startApart(layout, tool) }
		k.running = func(context.Context) bool { return runsApart(layout) }
	}
	return k
}

// holdsChats says whether new chats wait until an update has ended. On Linux they cannot start without
// Docker. On a Mac they can, and switching it on may take many minutes.
func (k *toolKeeper) holdsChats() bool { return k.host.system != "darwin" }

// startToolUpdate runs the update apart from this service. An update of SAM, or a restart of the
// service, would otherwise stop the package manager in the middle of its work. When the machine shuts
// down, only SAM's program is told, and gets the time to finish what must not be cut off.
func startToolUpdate(ctx context.Context, layout Layout, tool string) error {
	return command(ctx, "systemd-run", "--quiet", "--collect", "--unit", toolUpdateUnit,
		"--property=KillMode=mixed", "--property=TimeoutStopSec=20min",
		layout.Binary(), "machine", updateToolCommand, tool)
}

func toolUpdateRuns(ctx context.Context) bool {
	state, err := output(ctx, "systemctl", "show", "--property=ActiveState", "--value", toolUpdateUnit+".service")
	// Without an answer it may well run, and is asked again.
	return err != nil || (state != "inactive" && state != "failed")
}

// updateTool is what that unit runs.
func updateTool(ctx context.Context, layout Layout, host hostTools, tool string) error {
	update := toolUpdaters[host.system][tool]
	if update == nil {
		return fmt.Errorf("SAM has no update for %q on this machine", tool)
	}
	result := update(host, ctx, layout)
	if ctx.Err() != nil && result.Status == toolFailed {
		result.Problem, result.Packages = problemInterrupted, nil
	}
	return writeJSONFile(layout.updateResult(), result)
}

// report returns the tools of this machine, or nil if they are not known.
func (k *toolKeeper) report(ctx context.Context) []toolReport {
	tools := k.ownersTools(ctx)
	if k.host.system != "darwin" || tools == nil {
		return tools
	}
	// Looked up each time, which costs nothing: the owner may have used the command.
	return append([]toolReport{macDocker{k.layout}.report()}, tools...)
}

// ownersTools asks the tools once in a while.
func (k *toolKeeper) ownersTools(ctx context.Context) []toolReport {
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

// beginRestart announces that a slot which was running before is started again. It fails while an
// update keeps slots from starting.
func (m *slotManager) beginRestart() (ended func(), ok bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.held != nil {
		return nil, false
	}
	m.restarting++
	return func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		m.restarting--
	}, true
}

func (m *slotManager) restartingCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.restarting
}

// startsHeld returns what a start has to wait for, or nil.
func (m *slotManager) startsHeld() <-chan struct{} {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.held
}

// takeToolUpdate accepts an update that this machine's owner asked for. It returns at once: slots that
// are started again right now need Docker, and come first.
func (m *slotManager) takeToolUpdate(ctx context.Context, wants *requestedUpdate) {
	if wants == nil || validWorkspaceID(wants.ID) != nil {
		return
	}
	if exists(m.layout.updateRecord()) {
		slog.Warn("machine: requested update waits, an earlier one has not ended", "tool", wants.Tool)
		return
	}
	release, ok := m.holdStarts()
	if !ok {
		return // SAM offers it again
	}
	go func() {
		for wait := time.Now().Add(toolUpdateWaitsForSlots); m.restartingCount() > 0; pause(ctx, m.tools.every) {
			if ctx.Err() != nil || time.Now().After(wait) {
				release()
				return
			}
		}
		m.runToolUpdate(ctx, *wants, release)
	}()
}

// runToolUpdate does an update, unless SAM refuses it. SAM hands each one out once, so nothing
// happens here before it has confirmed that this machine may have it.
func (m *slotManager) runToolUpdate(ctx context.Context, wants requestedUpdate, release func()) {
	interrupted := &toolResult{Status: toolFailed, Problem: problemInterrupted}
	signature := wants.Signature
	wants.Signature = nil
	// The record comes first: after a power cut SAM must still hear about this update.
	record := updateRecord{requestedUpdate: wants, StartedAt: time.Now().UTC(), Result: interrupted}
	if err := writeJSONFile(m.layout.updateRecord(), record); err != nil {
		slog.Error("machine: update not recorded, so it does not run", "error", err)
		release()
		return
	}
	if err := m.layout.openLock(m.cp.id, wants.Tool, signature); err != nil {
		slog.Warn("machine: requested update refused by the lock of this machine", "tool", wants.Tool, "id", wants.ID, "reason", err)
		record.Result = &toolResult{Status: toolFailed, Problem: problemLocked}
		m.finishToolUpdate(ctx, record, release)
		return
	}
	err := m.cp.toolUpdate(ctx, record.ID, "start", struct{}{})
	var refused *statusError
	if errors.As(err, &refused) && refused.status/100 == 4 {
		slog.Warn("machine: SAM took a requested update back", "tool", wants.Tool, "error", err)
		m.forgetToolUpdate()
		release()
		return
	}
	switch {
	case err != nil: // SAM may believe that it runs
		slog.Error("machine: requested update not started, SAM did not answer", "tool", wants.Tool, "error", err)
	case toolUpdaters[m.tools.host.system][wants.Tool] == nil:
		slog.Error("machine: SAM asked for an update that this version does not have", "tool", wants.Tool)
		record.Result = &toolResult{Status: toolFailed, Problem: problemUnknownTool}
	default:
		_ = os.Remove(m.layout.updateResult())
		record.Result = nil
		if err = writeJSONFile(m.layout.updateRecord(), record); err == nil {
			slog.Info("machine: its owner asked for an update", "tool", wants.Tool, "id", wants.ID)
			err = m.tools.start(ctx, m.layout, wants.Tool)
		}
		if err != nil {
			slog.Error("machine: update not started", "tool", wants.Tool, "error", err)
			record.Result = interrupted
		}
	}
	m.finishToolUpdate(ctx, record, release)
}

func (m *slotManager) forgetToolUpdate() {
	if err := os.Remove(m.layout.updateRecord()); err != nil && !errors.Is(err, os.ErrNotExist) {
		slog.Error("machine: record of an update not deleted", "error", err)
	}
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
	if !m.tools.holdsChats() {
		release()
	}
	for record.Result == nil {
		if !m.tools.running(ctx) {
			record.Result = m.readToolResult(ctx)
			break
		}
		if time.Since(record.StartedAt) > toolUpdateHoldsChats {
			release()
		}
		pause(ctx, m.tools.every)
		if ctx.Err() != nil {
			return // the next service goes on
		}
	}
	release()
	m.tools.forgetReport()
	m.tellToolResult(ctx, record)
}

// tellToolResult repeats how an update ended until SAM has an answer.
func (m *slotManager) tellToolResult(ctx context.Context, record updateRecord) {
	for delay := time.Second; ctx.Err() == nil; delay = min(2*delay, time.Minute) {
		// With the versions of now, or the page would show the old ones beside this result.
		err := m.cp.toolUpdate(ctx, record.ID, "finish", struct {
			*toolResult
			Tools []toolReport `json:"tools,omitempty"`
			Lock  *lockReport  `json:"lock,omitempty"`
		}{record.Result, m.tools.report(ctx), m.layout.reportLock(m.tools.host.system)})
		var refused *statusError
		// A 404 is no refusal: an installation that went back to an older SAM does not know this
		// address, and hears the result when it is up to date again.
		if err == nil || (errors.As(err, &refused) && slices.Contains([]int{400, 401, 409, 410}, refused.status)) {
			slog.Info("machine: update ended", "tool", record.Tool, "status", record.Result.Status, "problem", record.Result.Problem, "error", err)
			m.forgetToolUpdate()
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
		result.To, _ = m.tools.host.dockerAnswers(ctx)
	}
	return &result
}

// toolUpdate tells SAM that this machine takes an update, or how it ended.
func (c *controlPlane) toolUpdate(ctx context.Context, id, step string, body any) error {
	path := "/api/machines/" + url.PathEscape(c.id.NodeID) + "/tool-updates/" + url.PathEscape(id) + "/" + step
	return c.post(ctx, path, c.id.MachineKey, body, nil)
}
