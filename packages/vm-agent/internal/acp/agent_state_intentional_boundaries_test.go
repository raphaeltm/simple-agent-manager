package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

func newAgentStateIntentionalBoundaryHost(t *testing.T, script promptRetryScript) (*SessionHost, *agentStateKernelProcess, *promptRetryFakeAgent) {
	t.Helper()
	host := newRecoveryTestHost(t, 3*time.Second)
	t.Cleanup(host.Stop)
	process := newAgentStateKernelProcess(t)
	peer := &promptRetryFakeAgent{t: t, reader: bufio.NewReader(agentStateKernelReader{process.agentInput}), writer: agentStateKernelWriter{process.agentOutput}, script: script}
	go peer.Serve()
	host.mu.Lock()
	host.process = process
	host.acpConn = acpsdk.NewClientSideConnection(&sessionHostClient{host: host}, process.Stdin(), process.Stdout())
	host.agentType = "claude-code"
	host.agentSupportsLoadSession = true
	host.setSessionIDLocked("acp-session-1")
	host.setStatusLocked(HostReady)
	host.mu.Unlock()
	return host, process, peer
}

func TestAgentStateIntentionalExitAfterInvocationKeepsSentOutcome(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	host, process, peer := newAgentStateIntentionalBoundaryHost(t, promptRetryScript{responses: []promptRetryResponse{{beforeReply: func(*promptRetryFakeAgent) { <-release }}}})
	replacement, starts, completed := startAgentStateIntentionalMonitor(t, host, process)
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(context.Background(), json.RawMessage(`"sent"`), promptRetryParams(), "viewer-1", false)
	}()
	waitFor(t, time.Second, func() bool { return peer.RequestCount() == 1 })
	host.StopProcessForPromptCancel()
	expectCompletion(t, completed, crashRecoveredStopReason, 3*time.Second, "already-invoked disconnect did not keep existing recovery semantics")
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("sent Run did not return")
	}
	if starts.Load() != 1 || peer.RequestCount() != 1 {
		t.Fatal("already-invoked stop changed delivery or restart count")
	}
	assertAgentStateCrashNotice(t, host, true, false)
	assertAgentStateNoIntentionalUnsentNotice(t, host)
	assertAgentStateNoReplayAndFollowup(t, host, replacement, completed, true)
}

func TestAgentStateIntentionalExitDuringPostErrorKeepsOriginalError(t *testing.T) {
	dir := t.TempDir()
	trigger, entered, release := filepath.Join(dir, "provider-error"), filepath.Join(dir, "entered"), filepath.Join(dir, "release")
	host, process, peer := newAgentStateIntentionalBoundaryHost(t, promptRetryScript{responses: []promptRetryResponse{{
		errMessage: "synthetic non-disconnect provider failure",
		beforeReply: func(*promptRetryFakeAgent) {
			if err := os.WriteFile(trigger, nil, 0o600); err != nil {
				t.Error(err)
			}
		},
	}}})
	host.stateCheck = &agentStateCheck{process: ProcessConfig{AcpArgs: []string{"-e", `
const fs=require('fs');
if(fs.existsSync(process.argv[1])) {
 fs.writeFileSync(process.argv[2],'entered');
 while(!fs.existsSync(process.argv[3])) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
}
process.stdout.write('ok');`, trigger, entered, release}}, timeout: 5 * time.Second, folder: "Claude/projects"}
	t.Cleanup(func() { _ = os.WriteFile(release, nil, 0o600) })
	replacement, starts, completed := startAgentStateIntentionalMonitor(t, host, process)
	errorsSeen := make(chan error, 4)
	priorComplete := host.config.OnPromptComplete
	host.config.OnPromptComplete = func(reason string, err error) { errorsSeen <- err; priorComplete(reason, err) }
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(context.Background(), json.RawMessage(`"provider-error"`), promptRetryParams(), "viewer-1", false)
	}()
	waitForAgentStateProbe(t, entered)
	if peer.RequestCount() != 1 {
		t.Fatal("post-error check did not follow one native invocation")
	}
	host.StopProcessForPromptCancel()
	waitFor(t, time.Second, func() bool { return host.Status() == HostStarting })
	_ = os.WriteFile(release, nil, 0o600)
	expectCompletion(t, completed, "error", 3*time.Second, "post-error stop replaced the original provider failure")
	select {
	case err := <-errorsSeen:
		if err == nil || !strings.Contains(err.Error(), "synthetic non-disconnect provider failure") {
			t.Fatal("post-error stop lost the original non-crash error")
		}
	case <-time.After(time.Second):
		t.Fatal("original error callback missing")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("post-error Run did not return")
	}
	waitFor(t, 3*time.Second, func() bool { return host.Status() == HostReady })
	host.mu.RLock()
	recovering := host.crashRecoveryInProgress
	host.mu.RUnlock()
	if recovering || starts.Load() != 1 || peer.RequestCount() != 1 {
		t.Fatal("post-error stop invented crash recovery or another send")
	}
	assertAgentStateCrashNotice(t, host, false, false)
	assertAgentStateNoIntentionalUnsentNotice(t, host)
	assertAgentStateNoReplayAndFollowup(t, host, replacement, completed, true)
}

func assertAgentStateNoIntentionalUnsentNotice(t *testing.T, host *SessionHost) {
	t.Helper()
	host.bufMu.RLock()
	defer host.bufMu.RUnlock()
	for _, message := range host.messageBuf {
		if strings.Contains(string(message.Data), "Your last message was not sent.") {
			t.Error("an already-invoked prompt received an unsent-message notice")
		}
	}
}

func TestAgentStateIntentionalExitBoundsDelayedProbeCleanup(t *testing.T) {
	host, process, peer := newAgentStateIntentionalBoundaryHost(t, promptRetryScript{})
	entered, stopChild := delayAgentStateProbeCleanup(t, host)
	replacement, starts, completed := startAgentStateIntentionalMonitor(t, host, process)
	host.SetNextPromptNote("pending instructions", true)
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(context.Background(), json.RawMessage(`"intentional-budget"`), promptRetryParams(), "viewer-1", false)
	}()
	waitForAgentStateProbe(t, entered)
	host.StopProcessForPromptCancel()
	expectCompletion(t, completed, PromptNotSentStopReason, 3*time.Second, "intentional exit did not settle within the configured probe cleanup budget")
	stopChild()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Run did not acknowledge released stdout cleanup")
	}
	if process.RecoveryNotify() != nil {
		t.Fatal("intentional cleanup budget registered crash recovery for an unsent prompt")
	}
	assertAgentStateIntentionalRestartOutcome(t, host, peer.RequestCount(), replacement, starts, completed)
}
