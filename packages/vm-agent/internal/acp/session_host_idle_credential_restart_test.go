package acp

import (
	"strings"
	"sync/atomic"
	"testing"
	"time"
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
	if got := host.RestartIdleAgentProcessForCredentialRenewal(); got != IdleCredentialRestartRestarted {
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
	if _, ok := host.beginPrompt(func() {}, nil); !ok {
		t.Fatal("prompt admission stayed closed after the restart")
	}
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
	if got := host.RestartIdleAgentProcessForCredentialRenewal(); got != IdleCredentialRestartBusy {
		t.Fatalf("outcome during a turn = %v, want Busy", got)
	}
	time.Sleep(200 * time.Millisecond)
	host.mu.RLock()
	intentional := host.intentionalProcessStop != nil
	host.mu.RUnlock()
	if firstProcess.stopCount.Load() != 0 || recorder.count() != 1 || intentional {
		t.Fatalf("the turn's process was touched: stops=%d processes=%d intentional=%v",
			firstProcess.stopCount.Load(), recorder.count(), intentional)
	}

	host.releasePrompt(attempt)
	if got := host.RestartIdleAgentProcessForCredentialRenewal(); got != IdleCredentialRestartRestarted {
		t.Fatalf("outcome after the turn = %v, want Restarted", got)
	}
	waitFor(t, 8*time.Second, func() bool { return recorder.count() >= 2 })
}

// No running process: nothing to replace, and the next start reads the current servers.
func TestSessionHost_IdleCredentialRestart_NoProcess(t *testing.T) {
	host, _, _, recorder := newCredentialRotationTestHost(t, "mcp-first", time.Minute)
	defer host.Stop()
	before := host.Status()
	if got := host.RestartIdleAgentProcessForCredentialRenewal(); got != IdleCredentialRestartNoProcess {
		t.Fatalf("outcome = %v, want NoProcess", got)
	}
	time.Sleep(1500 * time.Millisecond)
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
	go func() { done <- host.RestartIdleAgentProcessForCredentialRenewal() }()
	select {
	case <-gated.stopping:
	case <-time.After(5 * time.Second):
		t.Fatal("the restart never stopped the process")
	}
	if _, ok := host.beginPrompt(func() {}, nil); ok {
		t.Fatal("a prompt was admitted onto the process being stopped")
	}
	if got := host.RestartIdleAgentProcessForCredentialRenewal(); got != IdleCredentialRestartBusy {
		t.Fatalf("a second restart during the first = %v, want Busy", got)
	}
	close(gated.release)
	if got := <-done; got != IdleCredentialRestartRestarted {
		t.Fatalf("outcome = %v, want Restarted", got)
	}
	waitFor(t, 8*time.Second, func() bool { return recorder.count() >= 2 && host.Status() == HostReady })
	if _, ok := host.beginPrompt(func() {}, nil); !ok {
		t.Fatal("prompt admission stayed closed after the restart")
	}
}
