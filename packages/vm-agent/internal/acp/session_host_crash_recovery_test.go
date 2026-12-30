package acp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

type fakeAgentProcess struct {
	stdin           *io.PipeWriter
	stdout          *io.PipeReader
	stderr          io.Reader
	startedAt       time.Time
	stopCount       atomic.Int32
	waitCh          chan struct{}
	waitErr         error
	closeWaitOnStop bool
	recoveryMu      sync.Mutex
	recoveryNotify  recoveryNotify
}

func newFakeAgentProcess(startedAt time.Time, closeWaitOnStop bool) (*fakeAgentProcess, *io.PipeReader, *io.PipeWriter) {
	clientToAgentReader, clientToAgentWriter := io.Pipe()
	agentToClientReader, agentToClientWriter := io.Pipe()
	return &fakeAgentProcess{
		stdin:           clientToAgentWriter,
		stdout:          agentToClientReader,
		stderr:          bytes.NewReader(nil),
		startedAt:       startedAt,
		waitCh:          make(chan struct{}),
		closeWaitOnStop: closeWaitOnStop,
	}, clientToAgentReader, agentToClientWriter
}

func (p *fakeAgentProcess) Stdin() io.Writer                      { return p.stdin }
func (p *fakeAgentProcess) Stdout() io.Reader                     { return p.stdout }
func (p *fakeAgentProcess) Stderr() io.Reader                     { return p.stderr }
func (p *fakeAgentProcess) StartedAt() time.Time                  { return p.startedAt }
func (p *fakeAgentProcess) KillContainerProcesses(syscall.Signal) {}

func (p *fakeAgentProcess) Stop() error {
	p.stopCount.Add(1)
	if p.closeWaitOnStop {
		select {
		case <-p.waitCh:
		default:
			close(p.waitCh)
		}
	}
	return nil
}

func (p *fakeAgentProcess) Wait() error {
	<-p.waitCh
	return p.waitErr
}

func (p *fakeAgentProcess) SetRecoveryNotify(notify recoveryNotify) {
	p.recoveryMu.Lock()
	defer p.recoveryMu.Unlock()
	p.recoveryNotify = notify
}

func (p *fakeAgentProcess) RecoveryNotify() recoveryNotify {
	p.recoveryMu.Lock()
	defer p.recoveryMu.Unlock()
	return p.recoveryNotify
}

func serveRecoveryACP(t *testing.T, reader *io.PipeReader, writer *io.PipeWriter) {
	t.Helper()
	go func() {
		scanner := bufio.NewScanner(reader)
		for scanner.Scan() {
			var req struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
			}
			if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
				return
			}
			result := map[string]any{}
			switch req.Method {
			case acpsdk.AgentMethodInitialize:
				result = map[string]any{
					"protocolVersion": acpsdk.ProtocolVersionNumber,
					"agentCapabilities": map[string]any{
						"loadSession": true,
					},
					"authMethods": []any{},
				}
			case acpsdk.AgentMethodSessionLoad:
				result = map[string]any{"configOptions": []any{}}
			default:
				result = map[string]any{}
			}
			resp, err := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      json.RawMessage(req.ID),
				"result":  result,
			})
			if err != nil {
				return
			}
			_, _ = writer.Write(append(resp, '\n'))
		}
	}()
}

// assertSuccessfulRecoveryReportsRecovered drives a mid-prompt peer disconnect
// through the successful-restart branch of monitorProcessExit and asserts the
// agent-agnostic contract: exactly one LoadSession restart, exactly one stop of
// the old process, and a single "recovered" completion (never a terminal
// error). The host's watchdog must be long enough that the only completion path
// is the successful restart. Shared by the claude-code and openai-codex cases
// so neither test reimplements the assertion block.
func assertSuccessfulRecoveryReportsRecovered(t *testing.T, host *SessionHost, agentType, timeoutMsg string) {
	t.Helper()

	oldProc, _, _ := armRecoverablePrompt(t, host, agentType, 10*time.Second, true)

	var startCount atomic.Int32
	completed := startRecoveryMonitor(t, host, oldProc, agentType, countingSpawn(t, &startCount))
	finishWithPeerDisconnect(host)

	expectCompletion(t, completed, crashRecoveredStopReason, 2*time.Second, timeoutMsg)
	assertNoSecondCompletion(t, completed)
	if oldProc.stopCount.Load() != 1 {
		t.Fatalf("Stop count = %d, want 1", oldProc.stopCount.Load())
	}
	if startCount.Load() != 1 {
		t.Fatalf("restart count = %d, want 1 (LoadSession restart must run and report recovered)", startCount.Load())
	}
}

func TestSessionHost_HungDisconnectStopsProcessAndSignalsOnce(t *testing.T) {
	host := newRecoveryTestHost(t, 2*time.Second)
	defer host.Stop()

	assertSuccessfulRecoveryReportsRecovered(t, host, "claude-code", "timed out waiting for recovery completion")
}

func TestSessionHost_UnkillableProcessWatchdogSignalsError(t *testing.T) {
	host := newRecoveryTestHost(t, 20*time.Millisecond)
	defer host.Stop()

	_, completed, _ := armRecoverablePrompt(t, host, "openai-codex", 10*time.Second, false)
	finishWithPeerDisconnect(host)

	expectCompletion(t, completed, fatalErrorStopReason, time.Second, "watchdog did not emit terminal error")
	assertNoSecondCompletion(t, completed)
}

// TestSessionHost_WatchdogAfterMonitorSuccessDoesNotNilNewProcess isolates the
// watchdog-vs-success race by manually injecting the state monitorProcessExit
// would install on a successful restart (new process, cleared recovery flag,
// HostReady), rather than running the full restart path. This lets the test use
// a 20ms watchdog and deterministically assert the watchdog short-circuits on
// the cleared flag without nil-ing the freshly-installed process. The full
// monitorProcessExit restart path is exercised by
// TestSessionHost_HungDisconnectStopsProcessAndSignalsOnce.
func TestSessionHost_WatchdogAfterMonitorSuccessDoesNotNilNewProcess(t *testing.T) {
	host := newRecoveryTestHost(t, 20*time.Millisecond)
	defer host.Stop()

	_, completed, _ := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, false)
	finishWithPeerDisconnect(host)
	newProc, _, _ := newFakeAgentProcess(time.Now(), false)
	notify := host.process.RecoveryNotify()
	if notify == nil {
		t.Fatal("recovery notify was not armed")
	}
	notify(crashRecoveredStopReason, nil)

	host.mu.Lock()
	host.process = newProc
	host.clearCrashRecoveryLocked()
	host.setStatusLocked(HostReady)
	host.mu.Unlock()

	time.Sleep(80 * time.Millisecond)
	host.mu.RLock()
	gotProcess := host.process
	host.mu.RUnlock()
	if gotProcess != newProc {
		t.Fatal("watchdog nilled or replaced the new process after recovery resolved")
	}
	select {
	case reason := <-completed:
		if reason != crashRecoveredStopReason {
			t.Fatalf("stopReason = %q, want recovered", reason)
		}
	default:
		t.Fatal("missing monitor-success completion before watchdog fired")
	}
	assertNoSecondCompletion(t, completed)
}

func TestSessionHost_AutoSuspendDefersDuringStartingRecovery(t *testing.T) {
	host := newRecoveryTestHost(t, time.Second)
	host.config.IdleSuspendTimeout = 20 * time.Millisecond
	defer host.Stop()

	host.mu.Lock()
	host.setStatusLocked(HostStarting)
	host.crashRecoveryInProgress = true
	host.mu.Unlock()

	host.viewerMu.Lock()
	host.suspendTimer = time.AfterFunc(time.Hour, func() {})
	host.viewerMu.Unlock()

	done := make(chan struct{})
	go func() {
		host.autoSuspend()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("autoSuspend deadlocked")
	}

	host.viewerMu.Lock()
	timer := host.suspendTimer
	host.viewerMu.Unlock()
	if timer == nil {
		t.Fatal("autoSuspend did not re-arm timer during recovery")
	}
	host.mu.RLock()
	status := host.status
	inRecovery := host.crashRecoveryInProgress
	host.mu.RUnlock()
	if status != HostStarting || !inRecovery {
		t.Fatalf("autoSuspend killed recovery: status=%s inRecovery=%v", status, inRecovery)
	}
}

func TestSessionHost_RestartCountDecayWindow(t *testing.T) {
	host := newRecoveryTestHost(t, time.Second)
	defer host.Stop()
	host.config.RestartDecayWindow = 50 * time.Millisecond

	host.mu.Lock()
	host.restartCount = 2
	host.lastCrashTime = time.Now()
	host.applyRestartDecayLocked()
	if host.restartCount != 2 {
		t.Fatalf("restartCount decayed inside window: %d", host.restartCount)
	}
	host.lastCrashTime = time.Now().Add(-time.Second)
	host.applyRestartDecayLocked()
	if host.restartCount != 0 {
		t.Fatalf("restartCount = %d, want 0 after decay window", host.restartCount)
	}
	host.mu.Unlock()
}

func TestSessionHost_RecoveryNotifyOnceDoesNotWrapLaterNormalPrompt(t *testing.T) {
	host := newRecoveryTestHost(t, time.Second)
	defer host.Stop()

	_, completed, errs := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, false)
	agentType, _, _, notify, ok := host.beginCrashRecovery(json.RawMessage(`"req-1"`), "viewer-1")
	if !ok {
		t.Fatal("beginCrashRecovery failed")
	}
	if agentType != "claude-code" {
		t.Fatalf("agentType = %q, want claude-code", agentType)
	}
	host.mu.Lock()
	snapshot := host.crashRecoverySnapshotLocked()
	host.mu.Unlock()

	host.finishCrashRecoveryFailure(snapshot, "rapid exit", errors.New("rapid exit"), notify)
	host.finishCrashRecoveryFailure(snapshot, "max restarts", errors.New("max restarts"), notify)
	host.finishCrashRecoveryFailure(snapshot, "restart failed", errors.New("restart failed"), notify)
	notify(crashRecoveredStopReason, nil)
	host.finishCrashRecoveryFailure(snapshot, "watchdog", errors.New("watchdog"), notify)

	expectCompletion(t, completed, fatalErrorStopReason, time.Second, "missing recovery completion")
	select {
	case err := <-errs:
		if err == nil || err.Error() != "rapid exit" {
			t.Fatalf("first recovery err = %v, want rapid exit", err)
		}
	case <-time.After(time.Second):
		t.Fatal("missing recovery error")
	}
	assertNoSecondCompletion(t, completed)

	host.notifyPromptComplete("end_turn", nil)
	expectCompletion(t, completed, "end_turn", time.Second, "normal prompt completion was swallowed by recovery once")
}

// TestSessionHost_CodexCrashRecovery_ReportsRecovered proves that a successful
// LoadSession-based restart of an openai-codex agent is reported as "recovered"
// — identical to claude-code (TestSessionHost_HungDisconnectStopsProcessAndSignalsOnce).
// The resumed ACP session reuses the same session ID and conversation state, so
// the task continues with awaiting_followup rather than being marked failed. The
// long watchdog isolates this from the watchdog path so the only way to reach a
// completion signal is through the successful-restart branch of monitorProcessExit.
//
// Regression guard: this previously reported a terminal "error" via the
// resumeShouldReportTerminalErrorLocked codex guard, which converted every
// successful codex mid-prompt disconnect recovery into a false task failure.
func TestSessionHost_CodexCrashRecovery_ReportsRecovered(t *testing.T) {
	host := newRecoveryTestHost(t, 30*time.Second)
	defer host.Stop()

	assertSuccessfulRecoveryReportsRecovered(t, host, "openai-codex", "codex recovery did not report recovered")
}

func TestSessionHost_CodexCrashRecoveryStopsInterruptedPromptReports(t *testing.T) {
	reports := newActivityReportCapture(t)
	host := newRecoveryTestHost(t, 30*time.Second)
	defer host.Stop()
	host.config.ControlPlaneURL = reports.server.URL
	host.config.CallbackToken = "callback-token"
	host.config.ProjectID = "project"
	host.config.NodeID = "node"
	host.config.HTTPClient = reports.server.Client()
	host.config.ActivityRereportInterval = 10 * time.Millisecond
	oldProc, _, _ := armRecoverablePrompt(t, host, "openai-codex", 10*time.Second, true)
	attempt, ok := host.beginPrompt(func() {}, nil)
	if !ok {
		t.Fatal("initial prompt was not admitted")
	}
	host.markPromptStarted(attempt, host.acpConn, "acp-session-1", 1, "viewer-1")
	waitFor(t, time.Second, func() bool { return reports.count() >= 2 })
	var starts atomic.Int32
	completed := startRecoveryMonitor(t, host, oldProc, "openai-codex", countingSpawn(t, &starts))
	finishWithPeerDisconnect(host)
	expectCompletion(t, completed, crashRecoveredStopReason, 2*time.Second, "recovery did not settle")
	waitFor(t, time.Second, func() bool {
		_, payloads := reports.snapshot()
		return len(payloads) > 0 && payloads[len(payloads)-1].Activity == "idle"
	})
	// Observe multiple real reporter intervals after the positive idle callback.
	time.Sleep(60 * time.Millisecond)
	_, payloads := reports.snapshot()
	if last := payloads[len(payloads)-1]; last.Activity != "idle" {
		t.Fatalf("recovered idle overwritten by interrupted prompt reporter: %#v", last)
	}
	_, inFlight := host.activePromptAttempt()
	if host.Status() != HostReady || inFlight {
		t.Fatal("recovered host is not ready for a new prompt")
	}
}

func TestSessionHost_CodexCrashRecovery_LoadsCapturedSessionAfterLivePrerequisitesClear(t *testing.T) {
	host := newRecoveryTestHost(t, 30*time.Second)
	defer host.Stop()

	oldProc, _, _ := armRecoverablePrompt(t, host, "openai-codex", 10*time.Second, true)
	captured := host.captureCrashRecoveryPrerequisites()
	host.mu.Lock()
	host.setSessionIDLocked("")
	host.agentSupportsLoadSession = false
	host.mu.Unlock()

	var startCount atomic.Int32
	completed := startRecoveryMonitor(t, host, oldProc, "openai-codex", countingSpawn(t, &startCount))
	host.finishPromptWithError(
		context.Background(),
		json.RawMessage(`"req-captured"`),
		promptStartInfo{startedAt: time.Now(), viewerID: "viewer-1", recovery: captured},
		errors.New(`{"code":-32603,"message":"Internal error","data":{"error":"peer disconnected before response"}}`),
	)

	expectCompletion(t, completed, crashRecoveredStopReason, 2*time.Second, "captured-session LoadSession recovery did not complete")
	assertNoSecondCompletion(t, completed)
	if oldProc.stopCount.Load() != 1 {
		t.Fatalf("Stop count = %d, want 1", oldProc.stopCount.Load())
	}
	if startCount.Load() != 1 {
		t.Fatalf("restart count = %d, want one LoadSession restart", startCount.Load())
	}
	// The resumed ACP session ID must equal the captured (prompt-start) session
	// ID: recovery must LoadSession the exact prior conversation, never a fresh
	// NewSession. establishACPSession sets h.sessionID to the LoadSession target,
	// so a wrong/empty target would surface here.
	host.mu.RLock()
	resumed := string(host.sessionID)
	host.mu.RUnlock()
	if resumed != "acp-session-1" {
		t.Fatalf("resumed sessionID = %q, want captured prompt-start ID acp-session-1 (LoadSession must reuse the captured session, not NewSession)", resumed)
	}
}

// TestSessionHost_CrashRecovery_MaxRestartExhausted proves that exceeding the
// restart budget while a crash recovery episode is in flight resolves the
// stranded prompt to a terminal "fatal_error" instead of leaving it recovering. No
// restart is attempted once the budget is exhausted.
func TestSessionHost_CrashRecovery_MaxRestartExhausted(t *testing.T) {
	host := newRecoveryTestHost(t, 30*time.Second)
	defer host.Stop()
	host.config.MaxRestartAttempts = 1

	oldProc, _, _ := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, true)
	host.mu.Lock()
	host.restartCount = 1
	host.mu.Unlock()

	var startCount atomic.Int32
	completed := startRecoveryMonitor(t, host, oldProc, "claude-code", countingSpawn(t, &startCount))
	finishWithPeerDisconnect(host)

	expectCompletion(t, completed, fatalErrorStopReason, 2*time.Second, "max-restart exhaustion did not report terminal error")
	assertNoSecondCompletion(t, completed)
	if startCount.Load() != 0 {
		t.Fatalf("restart attempted despite exhausted budget: startCount=%d", startCount.Load())
	}
}

// TestSessionHost_CrashRecovery_RestartFails proves that when the recovery
// restart itself fails to spawn a new agent process, the stranded prompt is
// resolved to a terminal "fatal_error" rather than hanging in recovering state.
func TestSessionHost_CrashRecovery_RestartFails(t *testing.T) {
	host := newRecoveryTestHost(t, 30*time.Second)
	defer host.Stop()

	oldProc, _, _ := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, true)

	completed := startRecoveryMonitor(t, host, oldProc, "claude-code", func(*agentStartup) (agentProcess, error) {
		return nil, errors.New("spawn failed")
	})
	finishWithPeerDisconnect(host)

	expectCompletion(t, completed, fatalErrorStopReason, 2*time.Second, "failed restart did not report terminal error")
	assertNoSecondCompletion(t, completed)
}

func newRecoveryTestHost(t *testing.T, watchdog time.Duration) *SessionHost {
	t.Helper()
	return NewSessionHost(SessionHostConfig{
		GatewayConfig: GatewayConfig{
			SessionID:               "test-session",
			WorkspaceID:             "test-workspace",
			RecoveryWatchdogTimeout: watchdog,
			RestartDecayWindow:      time.Minute,
			InitializeTimeoutMs:     500,
			LoadSessionTimeoutMs:    500,
		},
		MessageBufferSize:  100,
		ViewerSendBuffer:   32,
		VerifyCodexRuntime: acceptCodexRuntime,
	})
}

// countingSpawn returns a StartProcess hook that increments startCount and
// spins up a fresh fake agent serving the recovery ACP handshake on each call.
func countingSpawn(t *testing.T, startCount *atomic.Int32) func(*agentStartup) (agentProcess, error) {
	t.Helper()
	return func(*agentStartup) (agentProcess, error) {
		startCount.Add(1)
		proc, reader, writer := newFakeAgentProcess(time.Now(), false)
		serveRecoveryACP(t, reader, writer)
		return proc, nil
	}
}

// startRecoveryMonitor wires a standalone runtime resolver, restart-spawn hook,
// and completion channel onto host, then drives monitorProcessExit for oldProc in
// a goroutine. The fake process is local, so an empty container ID models its real
// startup boundary and lets Codex write managed config into the test HOME.
func startRecoveryMonitor(t *testing.T, host *SessionHost, oldProc *fakeAgentProcess, agentType string, startProcess func(*agentStartup) (agentProcess, error)) chan string {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEX_HOME", "")
	host.config.ContainerResolver = func() (string, error) { return "", nil }
	host.config.StartProcess = startProcess
	completed := make(chan string, 2)
	host.config.OnPromptComplete = func(stopReason string, _ error) { completed <- stopReason }
	go host.monitorProcessExit(oldProc, agentType, &agentCredential{credentialKind: "api-key"}, nil)
	return completed
}

func armRecoverablePrompt(t *testing.T, host *SessionHost, agentType string, startedAgo time.Duration, waitClosesOnStop bool) (*fakeAgentProcess, chan string, chan error) {
	t.Helper()
	proc, _, _ := newFakeAgentProcess(time.Now().Add(-startedAgo), waitClosesOnStop)
	completed := make(chan string, 2)
	errs := make(chan error, 2)
	host.config.OnPromptComplete = func(stopReason string, promptErr error) {
		completed <- stopReason
		errs <- promptErr
	}
	host.mu.Lock()
	host.process = proc
	host.setStatusLocked(HostReady)
	host.agentType = agentType
	host.setSessionIDLocked("acp-session-1")
	host.agentSupportsLoadSession = true
	host.mu.Unlock()
	return proc, completed, errs
}

func assertNoSecondCompletion(t *testing.T, completed <-chan string) {
	t.Helper()
	select {
	case reason := <-completed:
		t.Fatalf("unexpected second completion: %q", reason)
	case <-time.After(80 * time.Millisecond):
	}
}

// finishWithPeerDisconnect simulates the hard ACP stdio disconnect that the
// recovery path is designed to survive: the prompt fails because the peer
// vanished mid-response.
func finishWithPeerDisconnect(host *SessionHost) {
	host.finishPromptWithError(
		context.Background(),
		json.RawMessage(`"req-1"`),
		promptStartInfo{startedAt: time.Now(), viewerID: "viewer-1"},
		errors.New("peer disconnected before response"),
	)
}

// expectCompletion blocks until a completion reason arrives and asserts it
// matches want, failing with timeoutMsg if the recovery path never reports.
func expectCompletion(t *testing.T, completed <-chan string, want string, timeout time.Duration, timeoutMsg string) {
	t.Helper()
	select {
	case reason := <-completed:
		if reason != want {
			t.Fatalf("stopReason = %q, want %q", reason, want)
		}
	case <-time.After(timeout):
		t.Fatal(timeoutMsg)
	}
}
