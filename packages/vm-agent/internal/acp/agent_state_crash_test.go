package acp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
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
