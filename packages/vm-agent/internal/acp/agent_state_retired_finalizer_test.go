package acp

import (
	"context"
	"encoding/json"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// The real newer Run installs its reporter. Calling the old finalizer afterwards
// isolates its identity guard without fabricating a production scheduling hook.
func TestAgentStateRetiredFinalizerPreservesNewPromptReporter(t *testing.T) {
	release := make(chan struct{})
	var released sync.Once
	unblock := func() { released.Do(func() { close(release) }) }
	t.Cleanup(unblock)
	host, peer := newPromptRetryTestHost(t, promptRetryScript{responses: []promptRetryResponse{{}, {beforeReply: func(*promptRetryFakeAgent) { <-release }}}})
	host.config.ActivityRereportInterval = time.Hour
	completed := make(chan string, 4)
	host.config.OnPromptComplete = func(reason string, _ error) { completed <- reason }
	host.HandlePrompt(context.Background(), json.RawMessage(`"old-completed"`), promptRetryParams(), "viewer-1", false)
	expectCompletion(t, completed, "end_turn", time.Second, "old prompt did not finish")
	host.promptMu.Lock()
	old := host.promptAttempt
	host.promptMu.Unlock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(context.Background(), json.RawMessage(`"new-live"`), promptRetryParams(), "viewer-1", false)
	}()
	waitFor(t, time.Second, func() bool { return peer.RequestCount() == 2 })
	host.promptCancelMu.Lock()
	reporterStarted := host.promptActivityCancel != nil
	host.promptCancelMu.Unlock()
	if !reporterStarted {
		t.Fatal("new native prompt did not install its reporter")
	}
	host.stopPromptActivityForAttempt(old)
	host.finishPromptForRetiredRuntime(old, nil, promptStartInfo{}, nil)
	current, ok := host.activePromptAttempt()
	if !ok || current == old {
		t.Fatal("new prompt lost admission ownership")
	}
	// An invoked RPC with no original error has no verdict for the retirement
	// leaf to publish, even if a stale caller reaches it.
	host.finishPromptForRetiredRuntime(current, nil, promptStartInfo{}, nil)
	host.promptCancelMu.Lock()
	reporterAlive := host.promptActivityCancel != nil
	host.promptCancelMu.Unlock()
	if !reporterAlive || host.Status() != HostPrompting || current.isTerminal() {
		t.Fatal("old retirement work stopped or settled the newer prompt")
	}
	select {
	case <-completed:
		t.Fatal("retirement leaf emitted an extra completion")
	default:
	}
	assertAgentStateNoIntentionalUnsentNotice(t, host)
	unblock()
	expectCompletion(t, completed, "end_turn", time.Second, "new prompt did not retain its native response")
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("new Run did not return")
	}
	assertNoSecondCompletion(t, completed)
}

func TestAgentStateRetiredEvictionRollbackKeepsUnsentOutcome(t *testing.T) {
	for _, cancel := range []bool{false, true} {
		t.Run(map[bool]string{false: "cleanup-only", true: "explicit-user-cancel"}[cancel], func(t *testing.T) { exerciseAgentStateRetiredRollback(t, cancel) })
	}
}

func exerciseAgentStateRetiredRollback(t *testing.T, cancel bool) {
	t.Helper()
	host, process, peer := newAgentStateIntentionalBoundaryHost(t, promptRetryScript{})
	entered := filepath.Join(t.TempDir(), "entered")
	host.stateCheck = &agentStateCheck{process: ProcessConfig{AcpArgs: []string{"-e", `require('fs').writeFileSync(process.argv[1],'entered');setInterval(()=>{},1000)`, entered}}, timeout: 5 * time.Second, folder: "Claude/projects"}
	replacement, starts, completed := startAgentStateIntentionalMonitor(t, host, process)
	host.SetNextPromptNote("pending instructions", true)
	accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`"parked-unsent"`), promptRetryParams(), "viewer-1", false, "", nil)
	if !ok {
		t.Fatal("prompt was not admitted")
	}
	done := make(chan struct{})
	go func() { defer close(done); accepted.Run() }()
	waitForAgentStateProbe(t, entered)
	_, rollback := host.PrepareEviction()
	host.StopProcessForPromptCancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("retired Run did not park and return")
	}
	if accepted.ctx.Err() != context.Canceled {
		t.Fatal("fixture did not reach Run's own deferred cancellation")
	}
	select {
	case <-completed:
		t.Fatal("eviction did not retain the terminal verdict")
	default:
	}
	if cancel {
		host.CancelPrompt()
	}
	rollback()
	want := PromptNotSentStopReason
	if cancel {
		want = "cancelled"
	}
	expectCompletion(t, completed, want, 3*time.Second, "rollback confused Run cleanup with a user's cancellation")
	if cancel {
		waitFor(t, 3*time.Second, func() bool { return host.Status() == HostReady })
		assertAgentStateNoIntentionalUnsentNotice(t, host)
		if starts.Load() != 1 || peer.RequestCount() != 0 || host.nextPromptNote.Load() == nil {
			t.Fatal("rollback changed an explicit cancellation's delivery or restart ownership")
		}
		assertAgentStateNoReplayAndFollowup(t, host, replacement, completed, true)
		return
	}
	assertAgentStateIntentionalRestartOutcome(t, host, peer.RequestCount(), replacement, starts, completed)
}
