package acp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// A filesystem diagnosis must not delay registering the existing crash-recovery
// episode. The held control makes the process exit while that diagnosis is in
// flight; the fast control completes it before the process monitor can run.
func TestAgentStateDisconnectDoesNotWaitForPostErrorProbe(t *testing.T) {
	for _, held := range []bool{false, true} {
		t.Run(map[bool]string{false: "fast-filesystem", true: "held-filesystem"}[held], func(t *testing.T) {
			exerciseAgentStateDisconnect(t, held)
		})
	}
}

func exerciseAgentStateDisconnect(t *testing.T, held bool) {
	t.Helper()
	dir := t.TempDir()
	trigger, entered, release := filepath.Join(dir, "disconnected"), filepath.Join(dir, "probe-entered"), filepath.Join(dir, "release")
	host, peer := newPromptRetryTestHost(t, promptRetryScript{responses: []promptRetryResponse{{
		errMessage: "peer disconnected before response",
		beforeReply: func(*promptRetryFakeAgent) {
			if err := os.WriteFile(trigger, nil, 0o600); err != nil {
				t.Errorf("create disconnect barrier: %v", err)
			}
		},
	}}})
	oldProc, _, _ := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, true)
	host.config.RecoveryWatchdogTimeout = 5 * time.Second
	host.config.InitializeTimeoutMs = 500
	host.config.LoadSessionTimeoutMs = 500
	hold := "false"
	if held {
		hold = "true"
	}
	host.stateCheck = &agentStateCheck{process: ProcessConfig{AcpArgs: []string{"-e", `
const fs=require('fs');
if(fs.existsSync(process.argv[1])) {
 fs.writeFileSync(process.argv[2],'entered');
 while(process.argv[4]==='true' && !fs.existsSync(process.argv[3])) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
 }
}
process.stdout.write('ok');`, trigger, entered, release, hold}}, timeout: 5 * time.Second, folder: "Claude/projects"}
	var starts atomic.Int32
	completed := startRecoveryMonitor(t, host, oldProc, "claude-code", countingSpawn(t, &starts))
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(context.Background(), json.RawMessage(`"disconnect"`), promptRetryParams(), "viewer-1", false)
	}()
	t.Cleanup(func() { _ = os.WriteFile(release, nil, 0o600) })
	reason := awaitAgentStateDisconnect(t, oldProc, completed, entered, held)
	if err := os.WriteFile(release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("prompt did not return after releasing the filesystem barrier")
	}
	if reason != crashRecoveredStopReason {
		t.Fatalf("stopReason=%q want recovered (held filesystem=%v)", reason, held)
	}
	if starts.Load() != 1 || oldProc.stopCount.Load() != 1 || peer.RequestCount() != 1 {
		t.Fatalf("restart=%d stop=%d prompt=%d; want one of each", starts.Load(), oldProc.stopCount.Load(), peer.RequestCount())
	}
	assertNoSecondCompletion(t, completed)
}

func awaitAgentStateDisconnect(t *testing.T, process *fakeAgentProcess, completed <-chan string, entered string, held bool) string {
	t.Helper()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	for {
		select {
		case reason := <-completed:
			return reason
		case <-ticker.C:
			if held {
				if _, err := os.Stat(entered); err == nil {
					// The old process exits only once the real Node post-error
					// probe is blocked. With the fix, recovery stops it instead.
					close(process.waitCh)
					held = false
				}
			}
		case <-timeout.C:
			t.Fatal("disconnect did not complete through the process monitor")
		}
	}
}

func TestAgentStatePrePromptProbeProcessExitUsesRecovery(t *testing.T) {
	for _, crash := range []bool{false, true} {
		t.Run(map[bool]string{false: "user-cancel", true: "process-exit"}[crash], func(t *testing.T) {
			exerciseAgentStatePrePromptExit(t, crash)
		})
	}
}

func exerciseAgentStatePrePromptExit(t *testing.T, crash bool) {
	t.Helper()
	host, peer := newPromptRetryTestHost(t, promptRetryScript{})
	oldProc, _, _ := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, true)
	host.config.RecoveryWatchdogTimeout = 5 * time.Second
	host.config.InitializeTimeoutMs = 500
	host.config.LoadSessionTimeoutMs = 500
	dir := t.TempDir()
	entered, release := filepath.Join(dir, "preflight-entered"), filepath.Join(dir, "release")
	host.stateCheck = &agentStateCheck{process: ProcessConfig{AcpArgs: []string{"-e", `
const fs=require('fs');
fs.writeFileSync(process.argv[1],'entered');
while(!fs.existsSync(process.argv[2])) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
process.stdout.write('ok');`, entered, release}}, timeout: 5 * time.Second, folder: "Claude/projects"}
	replacement, starts, completed := startAgentStateObservedRecovery(t, host, oldProc)
	host.SetNextPromptNote("pending instructions", true)
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(context.Background(), json.RawMessage(`"preflight-exit"`), promptRetryParams(), "viewer-1", false)
	}()
	t.Cleanup(func() { _ = os.WriteFile(release, nil, 0o600) })
	waitForAgentStateProbe(t, entered)
	if peer.RequestCount() != 0 {
		t.Fatal("held preflight already invoked ACP")
	}
	if crash {
		// Actual Wait exit, without a user cancellation or a fabricated ACP
		// error: the independent Node preflight is still blocked.
		close(oldProc.waitCh)
	} else {
		host.CancelPrompt()
	}
	want := "cancelled"
	if crash {
		want = crashRecoveredStopReason
	}
	var reason string
	select {
	case reason = <-completed:
	case <-time.After(4 * time.Second):
		t.Fatal("process exit or user cancellation did not settle the held preflight")
	}
	if err := os.WriteFile(release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Run did not return after releasing preflight")
	}
	if reason != want {
		t.Fatalf("stopReason=%q want=%q while the initial state probe blocked", reason, want)
	}
	if peer.RequestCount() != 0 || host.nextPromptNote.Load() == nil {
		t.Fatal("preflight interruption invoked ACP or consumed a pending note")
	}
	wantStarts := int32(0)
	if crash {
		wantStarts = 1
	}
	if starts.Load() != wantStarts {
		t.Fatalf("restart count=%d want=%d", starts.Load(), wantStarts)
	}
	assertAgentStateCrashNotice(t, host, crash, crash)
	assertNoSecondCompletion(t, completed)
	assertAgentStateNoReplayAndFollowup(t, host, replacement, completed, crash)
}

func startAgentStateObservedRecovery(t *testing.T, host *SessionHost, process *fakeAgentProcess) (*fakeACPServer, *atomic.Int32, chan string) {
	t.Helper()
	replacement, starts := newFakeACPServer(true, false), &atomic.Int32{}
	completed := startRecoveryMonitor(t, host, process, "claude-code", func(*agentStartup) (agentProcess, error) {
		starts.Add(1)
		process, reader, writer := newFakeAgentProcess(time.Now(), true)
		replacement.serve(reader, writer)
		return process, nil
	})
	return replacement, starts, completed
}

func assertAgentStateNoReplayAndFollowup(t *testing.T, host *SessionHost, replacement *fakeACPServer, completed <-chan string, crash bool) {
	t.Helper()
	if replacement.promptCalls.Load() != 0 {
		t.Fatal("recovery silently resent the accepted prompt")
	}
	if !crash {
		return
	}
	if replacement.loadSessionCalls.Load() != 1 || replacement.newSessionCalls.Load() != 0 {
		t.Fatal("recovery failed to load exactly the original session")
	}
	select {
	case session := <-replacement.loadSessionIDs:
		if session != "acp-session-1" {
			t.Fatal("recovery loaded a different conversation")
		}
	default:
		t.Fatal("recovery supplied no LoadSession target")
	}
	host.HandlePrompt(context.Background(), json.RawMessage(`"healthy-followup"`), promptRetryParams(), "viewer-1", false)
	expectCompletion(t, completed, "end_turn", time.Second, "recovered chat did not accept a healthy follow-up")
	if replacement.promptCalls.Load() != 1 || host.Status() != HostReady {
		t.Fatal("recovered chat did not invoke the follow-up exactly once")
	}
	assertNoSecondCompletion(t, completed)
}

func assertAgentStateCrashNotice(t *testing.T, host *SessionHost, recovered, unsent bool) {
	t.Helper()
	var report AgentCrashReportMessage
	host.bufMu.RLock()
	for _, message := range host.messageBuf {
		var candidate AgentCrashReportMessage
		if json.Unmarshal(message.Data, &candidate) == nil && candidate.Type == MsgAgentCrashReport {
			report = candidate
		}
	}
	host.bufMu.RUnlock()
	if report.Recovered != recovered {
		t.Fatal("crash report does not match the actual process-exit outcome")
	}
	if strings.Contains(report.Message, "Your last message was not sent.") != unsent {
		t.Fatal("crash report lost or fabricated the unsent-message notice")
	}
	if unsent && !strings.Contains(report.Message, "Please send it again.") {
		t.Fatal("recovered unsent prompt has no explicit resend instruction")
	}
}

func TestAgentStatePostErrorProbeProcessExitUsesRecovery(t *testing.T) {
	for _, crash := range []bool{false, true} {
		t.Run(map[bool]string{false: "user-cancel", true: "process-exit"}[crash], func(t *testing.T) {
			exerciseAgentStatePostErrorExit(t, crash)
		})
	}
}

func exerciseAgentStatePostErrorExit(t *testing.T, crash bool) {
	t.Helper()
	dir := t.TempDir()
	trigger, entered := filepath.Join(dir, "reply-returned"), filepath.Join(dir, "post-error-entered")
	host, peer := newPromptRetryTestHost(t, promptRetryScript{responses: []promptRetryResponse{{
		errMessage: "synthetic non-disconnect provider failure",
		beforeReply: func(*promptRetryFakeAgent) {
			if err := os.WriteFile(trigger, nil, 0o600); err != nil {
				t.Error(err)
			}
		},
	}}})
	oldProc, _, _ := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, true)
	host.config.RecoveryWatchdogTimeout = 5 * time.Second
	host.config.InitializeTimeoutMs = 500
	host.config.LoadSessionTimeoutMs = 500
	host.stateCheck = &agentStateCheck{process: ProcessConfig{AcpArgs: []string{"-e", `
const fs=require('fs');
if(fs.existsSync(process.argv[1])) {
 fs.writeFileSync(process.argv[2],'entered');
 setInterval(()=>{},1000);
} else process.stdout.write('ok');`, trigger, entered}}, timeout: 5 * time.Second, folder: "Claude/projects"}
	replacement, starts, completed := startAgentStateObservedRecovery(t, host, oldProc)
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(context.Background(), json.RawMessage(`"post-error-exit"`), promptRetryParams(), "viewer-1", false)
	}()
	waitForAgentStateProbe(t, entered)
	if peer.RequestCount() != 1 {
		t.Fatal("post-error probe did not follow one real ACP invocation")
	}
	if crash {
		close(oldProc.waitCh)
	} else {
		host.CancelPrompt()
	}
	want := "cancelled"
	if crash {
		want = crashRecoveredStopReason
	}
	expectCompletion(t, completed, want, 4*time.Second, "post-error probe did not settle")
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("post-error Run did not return after interruption")
	}
	if peer.RequestCount() != 1 || starts.Load() != map[bool]int32{false: 0, true: 1}[crash] {
		t.Fatal("post-error interruption replayed a prompt or changed restart ownership")
	}
	assertAgentStateCrashNotice(t, host, crash, false)
	assertNoSecondCompletion(t, completed)
	assertAgentStateNoReplayAndFollowup(t, host, replacement, completed, crash)
}
