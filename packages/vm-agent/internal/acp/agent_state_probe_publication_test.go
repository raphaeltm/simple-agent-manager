package acp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestAgentStateExitBeforeProbePublicationStartsNoNode(t *testing.T) {
	for _, cancel := range []bool{false, true} {
		t.Run(map[bool]string{false: "disconnect", true: "user-cancel"}[cancel], func(t *testing.T) {
			exerciseAgentStateExitBeforePublication(t, cancel)
		})
	}
}

func exerciseAgentStateExitBeforePublication(t *testing.T, cancel bool) {
	t.Helper()
	host, peer := newPromptRetryTestHost(t, promptRetryScript{})
	process, _, _ := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, true)
	host.config.RecoveryWatchdogTimeout = 5 * time.Second
	gate := &agentStateStartGate{entered: make(chan struct{}), release: make(chan struct{})}
	host.config.ErrorReporter = gate
	dir := t.TempDir()
	entered, release := filepath.Join(dir, "unexpected-node"), filepath.Join(dir, "release-node")
	host.stateCheck = &agentStateCheck{process: ProcessConfig{AcpArgs: []string{"-e", `
const fs=require('fs');fs.writeFileSync(process.argv[1],'entered');
while(!fs.existsSync(process.argv[2])) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
process.stdout.write('ok');`, entered, release}}, timeout: 5 * time.Second, folder: "Claude/projects"}
	replacement, _, completed := startAgentStateObservedRecovery(t, host, process)
	accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`"exit-before-publication"`), promptRetryParams(), "viewer-1", false, "", nil)
	if !ok {
		t.Fatal("prompt was not admitted")
	}
	var contextGate *agentStateRunContextGate
	if cancel {
		contextGate = &agentStateRunContextGate{Context: accepted.ctx, entered: make(chan struct{}), release: make(chan struct{})}
		accepted.ctx = contextGate
		t.Cleanup(contextGate.unblock)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		accepted.Run()
	}()
	select {
	case <-gate.entered:
	case <-time.After(time.Second):
		t.Fatal("Run did not reach its existing status-report dependency")
	}
	host.stderrMu.Lock()
	stderrHeld := true
	unblockStderr := func() {
		if stderrHeld {
			host.stderrMu.Unlock()
			stderrHeld = false
		}
	}
	t.Cleanup(func() { gate.unblock(); _ = os.WriteFile(release, nil, 0o600); unblockStderr() })
	close(process.waitCh)
	waitFor(t, time.Second, func() bool {
		host.mu.RLock()
		observed := host.stateProbeExitedProcess == process
		host.mu.RUnlock()
		return observed
	})
	gate.unblock()
	if cancel {
		assertAgentStateBeforePublicationCancel(t, host, contextGate, unblockStderr, done, replacement, completed)
		return
	}
	assertAgentStateSkippedKnownDeadNode(t, host, entered)
	unblockStderr()
	expectCompletion(t, completed, crashRecoveredStopReason, 3*time.Second, "latched exit did not use existing recovery")
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("latched-exit Run did not return")
	}
	if peer.RequestCount() != 0 {
		t.Fatal("latched exit invoked the old peer")
	}
	assertAgentStateCrashNotice(t, host, true, true)
	assertAgentStateNoReplayAndFollowup(t, host, replacement, completed, true)
}

func assertAgentStateBeforePublicationCancel(t *testing.T, host *SessionHost, contextGate *agentStateRunContextGate, unblockStderr func(), done <-chan struct{}, replacement *fakeACPServer, completed <-chan string) {
	t.Helper()
	select {
	case <-contextGate.entered:
	case <-time.After(time.Second):
		t.Fatal("Run did not reach its post-proof context decision")
	}
	host.CancelPrompt()
	contextGate.unblock()
	expectCompletion(t, completed, "cancelled", time.Second, "post-proof cancellation did not settle")
	if host.Status() != HostStarting {
		t.Fatal("post-proof cancellation admitted work on a dead peer")
	}
	unblockStderr()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("cancelled Run did not return")
	}
	waitFor(t, 3*time.Second, func() bool { return host.loadMirroredStatus() == HostReady })
	assertAgentStateCrashNotice(t, host, false, false)
	assertAgentStateNoReplayAndFollowup(t, host, replacement, completed, true)
}

func assertAgentStateSkippedKnownDeadNode(t *testing.T, host *SessionHost, entered string) {
	t.Helper()
	// The monitor must read stderr before taking decisionMu. Keeping stderr
	// held means only Run can own decisionMu here, after skipping the new Node
	// I/O and entering ordinary crash recovery. No timing guess is needed.
	unexpectedNode := false
	waitFor(t, time.Second, func() bool {
		if _, err := os.Stat(entered); err == nil {
			unexpectedNode = true
			return true
		}
		if !host.evictionDecisionMu.TryLock() {
			return true
		}
		host.evictionDecisionMu.Unlock()
		return false
	})
	if unexpectedNode {
		t.Fatal("a new blocking Node probe started after genuine process exit proof")
	}
}

type agentStateStartGate struct {
	entered, release chan struct{}
	enter, leave     sync.Once
}

func (*agentStateStartGate) ReportError(error, string, string, map[string]interface{}) {}
func (*agentStateStartGate) ReportWarn(string, string, string, map[string]interface{}) {}
func (g *agentStateStartGate) ReportInfo(message, _, _ string, _ map[string]interface{}) {
	if message == "ACP Prompt started" {
		g.enter.Do(func() { close(g.entered); <-g.release })
	}
}
func (g *agentStateStartGate) unblock() { g.leave.Do(func() { close(g.release) }) }

type agentStateRunContextGate struct {
	context.Context
	entered, release chan struct{}
	enter, leave     sync.Once
}

func (c *agentStateRunContextGate) Err() error {
	c.enter.Do(func() { close(c.entered); <-c.release })
	return c.Context.Err()
}

func (c *agentStateRunContextGate) unblock() { c.leave.Do(func() { close(c.release) }) }
