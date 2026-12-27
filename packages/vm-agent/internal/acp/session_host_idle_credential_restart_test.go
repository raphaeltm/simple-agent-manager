package acp

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// gatedStopProcess holds Stop until the test releases it, so a test can act while
// the idle restart is between its decision and the process's exit.
type gatedStopProcess struct {
	*fakeAgentProcess
	stopping chan struct{}
	release  chan struct{}
	gate     *atomic.Bool
}

func (p *gatedStopProcess) Stop() error {
	if p.gate.Load() {
		close(p.stopping)
		<-p.release
	}
	return p.fakeAgentProcess.Stop()
}

// cleanupErrorStopProcess exits on Stop but reports a cleanup error, as AgentProcess.Stop
// does when container process cleanup fails after the host process exited.
type cleanupErrorStopProcess struct {
	*fakeAgentProcess
}

func (p *cleanupErrorStopProcess) Stop() error {
	_ = p.fakeAgentProcess.Stop()
	return errors.New("container process cleanup failed")
}

// An idle agent is replaced in place and resumes the same conversation with the
// renewed SAM MCP token, without counting a crash or stopping the host.
func TestSessionHost_IdleCredentialRestart_ResumesWithRenewedToken(t *testing.T) {
	host, cp, acpServer, recorder := newCredentialRotationTestHost(t, "mcp-first", time.Minute)
	defer host.Stop()

	startAgentThroughDoomedRequest(t, host, true)
	if params := nextLoadSessionParams(t, acpServer); !strings.Contains(params, "Bearer mcp-first") {
		t.Fatalf("setup: initial MCP servers = %s", params)
	}
	<-acpServer.loadSessionIDs
	firstProcess, _ := recorder.at(0)

	host.SetMcpServers([]McpServerEntry{{URL: "https://api.example.test/mcp", Token: "mcp-renewed", Name: SamMcpServerName}})
	if got := host.RestartIdleAgentProcessForCredentialRenewal(time.Minute); got != IdleCredentialRestartRestarted {
		t.Fatalf("outcome = %v, want Restarted", got)
	}
	if firstProcess.stopCount.Load() == 0 {
		t.Fatal("the idle agent process was not stopped")
	}
	waitFor(t, 8*time.Second, func() bool { return recorder.count() >= 2 })
	waitFor(t, 8*time.Second, func() bool { return host.Status() == HostReady && cp.count("idle") >= 1 })

	params := nextLoadSessionParams(t, acpServer)
	if !strings.Contains(params, "Bearer mcp-renewed") || strings.Contains(params, "mcp-first") {
		t.Fatalf("restart MCP servers = %s, want only the renewed token", params)
	}
	select {
	case id := <-acpServer.loadSessionIDs:
		if id != "acp-session-1" {
			t.Fatalf("restart resumed %q, want acp-session-1", id)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the restart did not LoadSession")
	}
	if got := acpServer.newSessionCalls.Load(); got != 0 {
		t.Fatalf("NewSession calls = %d: the restart must resume, not fork", got)
	}
	host.mu.RLock()
	restartCount := host.restartCount
	host.mu.RUnlock()
	if restartCount != 0 || cp.count("error") != 0 {
		t.Fatalf("restartCount = %d, activities = %v: a renewal restart is not a crash", restartCount, cp.activities())
	}
	waitFor(t, 8*time.Second, func() bool {
		_, ok := host.beginPrompt(func() {}, nil)
		return ok
	})
}

// A turn in progress is never interrupted: the restart reports Busy and touches
// nothing, and goes ahead once the turn has ended.
func TestSessionHost_IdleCredentialRestart_NeverInterruptsATurn(t *testing.T) {
	host, _, acpServer, recorder := newCredentialRotationTestHost(t, "mcp-first", time.Minute)
	defer host.Stop()
	startAgentThroughDoomedRequest(t, host, true)
	<-acpServer.loadSessionIDs
	firstProcess, _ := recorder.at(0)

	attempt, ok := host.beginPrompt(func() {}, nil)
	if !ok {
		t.Fatal("setup: prompt not admitted")
	}
	if got := host.RestartIdleAgentProcessForCredentialRenewal(time.Minute); got != IdleCredentialRestartBusy {
		t.Fatalf("outcome during a turn = %v, want Busy", got)
	}
	// Busy is decided synchronously and starts nothing, so no wait is needed here.
	host.mu.RLock()
	intentional := host.intentionalProcessStop != nil
	host.mu.RUnlock()
	if firstProcess.stopCount.Load() != 0 || recorder.count() != 1 || intentional {
		t.Fatalf("the turn's process was touched: stops=%d processes=%d intentional=%v",
			firstProcess.stopCount.Load(), recorder.count(), intentional)
	}

	host.releasePrompt(attempt)
	if got := host.RestartIdleAgentProcessForCredentialRenewal(time.Minute); got != IdleCredentialRestartRestarted {
		t.Fatalf("outcome after the turn = %v, want Restarted", got)
	}
	waitFor(t, 8*time.Second, func() bool { return recorder.count() >= 2 })
}

// No running process: nothing to replace, and the next start reads the current servers.
func TestSessionHost_IdleCredentialRestart_NoProcess(t *testing.T) {
	host, _, _, recorder := newCredentialRotationTestHost(t, "mcp-first", time.Minute)
	defer host.Stop()
	before := host.Status()
	if got := host.RestartIdleAgentProcessForCredentialRenewal(time.Minute); got != IdleCredentialRestartNoProcess {
		t.Fatalf("outcome = %v, want NoProcess", got)
	}
	host.mu.RLock()
	intentional := host.intentionalProcessStop != nil
	host.mu.RUnlock()
	if recorder.count() != 0 || host.Status() != before || intentional {
		t.Fatalf("processes=%d status %s -> %s intentional=%v", recorder.count(), before, host.Status(), intentional)
	}
}

// While the process is being stopped, a prompt cannot be admitted onto it.
func TestSessionHost_IdleCredentialRestart_ClosesAdmissionWhileStopping(t *testing.T) {
	host, _, acpServer, recorder := newCredentialRotationTestHost(t, "mcp-first", time.Minute)
	defer host.Stop()
	gate := &atomic.Bool{}
	var gated *gatedStopProcess
	start := host.config.StartProcess
	host.config.StartProcess = func(startup *agentStartup) (agentProcess, error) {
		proc, err := start(startup)
		if err != nil || gated != nil {
			return proc, err
		}
		gated = &gatedStopProcess{fakeAgentProcess: proc.(*fakeAgentProcess), stopping: make(chan struct{}), release: make(chan struct{}), gate: gate}
		return gated, nil
	}
	startAgentThroughDoomedRequest(t, host, true)
	<-acpServer.loadSessionIDs

	gate.Store(true)
	done := make(chan IdleCredentialRestartOutcome, 1)
	go func() { done <- host.RestartIdleAgentProcessForCredentialRenewal(time.Minute) }()
	select {
	case <-gated.stopping:
	case <-time.After(5 * time.Second):
		t.Fatal("the restart never stopped the process")
	}
	if _, ok := host.beginPrompt(func() {}, nil); ok {
		t.Fatal("a prompt was admitted onto the process being stopped")
	}
	if got := host.RestartIdleAgentProcessForCredentialRenewal(time.Minute); got != IdleCredentialRestartBusy {
		t.Fatalf("a second restart during the first = %v, want Busy", got)
	}
	close(gated.release)
	if got := <-done; got != IdleCredentialRestartRestarted {
		t.Fatalf("outcome = %v, want Restarted", got)
	}
	// Stop has returned, but the monitor has not handled the exit yet (it waits before
	// detaching the process): the stopped process is still attached and the host still
	// reads ready, so admission must stay closed until the exit is handled.
	if _, ok := host.beginPrompt(func() {}, nil); ok {
		t.Fatal("a prompt was admitted onto the stopped process before its exit was handled")
	}
	// Ready is set just before the exit handler releases the fence, so wait for admission.
	waitFor(t, 8*time.Second, func() bool {
		if recorder.count() < 2 || host.Status() != HostReady {
			return false
		}
		_, ok := host.beginPrompt(func() {}, nil)
		return ok
	})
}

func setHarnessWork(host *SessionHost, state harnessWorkState, progressAt time.Time) {
	host.harnessWorkMu.Lock()
	host.harnessWork = harnessWorkStatus{State: state, Count: 1, Source: claudeHarnessWorkSource, ProgressAt: progressAt}
	host.harnessWorkMu.Unlock()
}

// Background work the harness owns outlives the turn: the restart waits for it, and for
// the settling window after it, then goes ahead.
func TestSessionHost_IdleCredentialRestart_WaitsForHarnessBackgroundWork(t *testing.T) {
	host, _, acpServer, recorder := newCredentialRotationTestHost(t, "mcp-first", time.Minute)
	defer host.Stop()
	startAgentThroughDoomedRequest(t, host, true)
	<-acpServer.loadSessionIDs
	firstProcess, _ := recorder.at(0)

	setHarnessWork(host, harnessWorkActive, time.Now())
	if got := host.RestartIdleAgentProcessForCredentialRenewal(5 * time.Minute); got != IdleCredentialRestartBusy {
		t.Fatalf("outcome with background work running = %v, want Busy", got)
	}
	setHarnessWork(host, harnessWorkSettling, time.Now().Add(-time.Minute))
	if got := host.RestartIdleAgentProcessForCredentialRenewal(5 * time.Minute); got != IdleCredentialRestartBusy {
		t.Fatalf("outcome one minute after the work settled = %v, want Busy", got)
	}
	if firstProcess.stopCount.Load() != 0 {
		t.Fatal("the process was stopped while background work was live")
	}
	setHarnessWork(host, harnessWorkSettling, time.Now().Add(-10*time.Minute))
	if got := host.RestartIdleAgentProcessForCredentialRenewal(5 * time.Minute); got != IdleCredentialRestartRestarted {
		t.Fatalf("outcome after the settling window = %v, want Restarted", got)
	}
	waitFor(t, 8*time.Second, func() bool { return recorder.count() >= 2 })
}

// A session that cannot resume its conversation, or whose credential is a file the
// restart would rewrite, is never restarted for a renewal.
func TestSessionHost_IdleCredentialRestart_UnsupportedSessionsAreNotTouched(t *testing.T) {
	cases := map[string]func(h *SessionHost){
		"no LoadSession": func(h *SessionHost) { h.agentSupportsLoadSession = false },
		"auth file":      func(h *SessionHost) { h.credInjectionMode = "auth-file" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			host, _, acpServer, recorder := newCredentialRotationTestHost(t, "mcp-first", time.Minute)
			defer host.Stop()
			startAgentThroughDoomedRequest(t, host, true)
			<-acpServer.loadSessionIDs
			firstProcess, _ := recorder.at(0)
			host.mu.Lock()
			mutate(host)
			host.mu.Unlock()
			if got := host.RestartIdleAgentProcessForCredentialRenewal(time.Minute); got != IdleCredentialRestartUnsupported {
				t.Fatalf("outcome = %v, want Unsupported", got)
			}
			if firstProcess.stopCount.Load() != 0 || recorder.count() != 1 {
				t.Fatalf("stops=%d processes=%d: an unsupported session was restarted", firstProcess.stopCount.Load(), recorder.count())
			}
			if _, ok := host.beginPrompt(func() {}, nil); !ok {
				t.Fatal("prompt admission was closed")
			}
		})
	}
}

// A Stop that reports a cleanup error after the process exited still restarts the agent
// once, and prompts stay out until the exit is handled.
func TestSessionHost_IdleCredentialRestart_StopErrorKeepsAdmissionClosedUntilExit(t *testing.T) {
	host, _, acpServer, recorder := newCredentialRotationTestHost(t, "mcp-first", time.Minute)
	defer host.Stop()
	wrapped := false
	start := host.config.StartProcess
	host.config.StartProcess = func(startup *agentStartup) (agentProcess, error) {
		proc, err := start(startup)
		if err != nil || wrapped {
			return proc, err
		}
		wrapped = true
		return &cleanupErrorStopProcess{fakeAgentProcess: proc.(*fakeAgentProcess)}, nil
	}
	startAgentThroughDoomedRequest(t, host, true)
	<-acpServer.loadSessionIDs

	if got := host.RestartIdleAgentProcessForCredentialRenewal(time.Minute); got != IdleCredentialRestartRestarted {
		t.Fatalf("outcome = %v, want Restarted (a cleanup error must not cause a repeated restart)", got)
	}
	if _, ok := host.beginPrompt(func() {}, nil); ok {
		t.Fatal("a prompt was admitted onto the stopped process before its exit was handled")
	}
	// Ready is set just before the exit handler releases the fence, so wait for admission.
	waitFor(t, 8*time.Second, func() bool {
		if recorder.count() < 2 || host.Status() != HostReady {
			return false
		}
		_, ok := host.beginPrompt(func() {}, nil)
		return ok
	})
}

// The agent can work with no prompt in flight (a turn it starts itself) and a tool call
// can run silently for minutes: the restart waits for open tool calls and for the
// settling window after the agent's last session update, both seen through the real
// session/update handler.
func TestSessionHost_IdleCredentialRestart_WaitsForAgentActivityWithoutAPrompt(t *testing.T) {
	host, _, acpServer, recorder := newCredentialRotationTestHost(t, "mcp-first", time.Minute)
	defer host.Stop()
	startAgentThroughDoomedRequest(t, host, true)
	<-acpServer.loadSessionIDs
	firstProcess, _ := recorder.at(0)

	var offset atomic.Int64
	host.config.Now = func() time.Time { return time.Now().Add(time.Duration(offset.Load())) }
	advance := func(d time.Duration) { offset.Add(int64(d)) }
	client := &sessionHostClient{host: host}
	update := func(u acpsdk.SessionUpdate) {
		if err := client.SessionUpdate(context.Background(), acpsdk.SessionNotification{SessionId: "sess", Update: u}); err != nil {
			t.Fatal(err)
		}
	}

	update(acpsdk.SessionUpdate{ToolCall: &acpsdk.SessionUpdateToolCall{
		ToolCallId: "call-long", Title: "run tests", Status: acpsdk.ToolCallStatusInProgress,
	}})
	advance(10 * time.Minute)
	if got := host.RestartIdleAgentProcessForCredentialRenewal(5 * time.Minute); got != IdleCredentialRestartBusy {
		t.Fatalf("outcome with a silent tool call open = %v, want Busy", got)
	}
	completed := acpsdk.ToolCallStatusCompleted
	update(acpsdk.SessionUpdate{ToolCallUpdate: &acpsdk.SessionToolCallUpdate{
		ToolCallId: "call-long", Status: acpsdk.PatchFromPtr(&completed),
	}})
	advance(time.Minute)
	if got := host.RestartIdleAgentProcessForCredentialRenewal(5 * time.Minute); got != IdleCredentialRestartBusy {
		t.Fatalf("outcome a minute after the agent's last update = %v, want Busy", got)
	}
	if firstProcess.stopCount.Load() != 0 {
		t.Fatal("the process was stopped while the agent was working")
	}
	advance(10 * time.Minute)
	if got := host.RestartIdleAgentProcessForCredentialRenewal(5 * time.Minute); got != IdleCredentialRestartRestarted {
		t.Fatalf("outcome after the agent went quiet = %v, want Restarted", got)
	}
	waitFor(t, 8*time.Second, func() bool { return recorder.count() >= 2 })
}
