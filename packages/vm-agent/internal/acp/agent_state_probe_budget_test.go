package acp

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

func TestAgentStateProbeExitWaitRequiresTerminalAcknowledgement(t *testing.T) {
	for _, ack := range []string{"rpc", "terminal", "cancel-context-only"} {
		t.Run(ack, func(t *testing.T) {
			host, _ := newPromptRetryTestHost(t, promptRetryScript{})
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			attempt := &promptAttempt{ctx: ctx, rpcDone: make(chan struct{}), done: make(chan struct{})}
			switch ack {
			case "rpc":
				close(attempt.rpcDone)
			case "terminal":
				close(attempt.done)
			default:
				cancel() // Context cancellation alone must not release the monitor.
			}
			result := host.waitForAgentStateProbeExit(attempt, time.Millisecond)
			if result.attempt != attempt || result.budgetExpired != (ack == "cancel-context-only") {
				t.Fatal("probe wait confused a request cancellation with terminal acknowledgement")
			}
		})
	}
}

func TestAgentStateProbeBudgetPreservesLateOwner(t *testing.T) {
	for _, owner := range []string{"user-cancel", "deadline", "terminal", "none"} {
		t.Run(owner, func(t *testing.T) { exerciseAgentStateProbeBudgetOwner(t, owner) })
	}
}

func exerciseAgentStateProbeBudgetOwner(t *testing.T, owner string) {
	t.Helper()
	host, peer := newPromptRetryTestHost(t, promptRetryScript{})
	process, completed, _ := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, true)
	host.config.PromptTimeout = time.Minute
	parent := &agentStateDeadlineContext{Context: context.Background(), done: make(chan struct{})}
	accepted, ok := host.AcceptPrompt(parent, json.RawMessage(`"budget-owner"`), promptRetryParams(), "viewer-1", false, "", nil)
	if !ok {
		t.Fatal("prompt was not admitted")
	}
	defer accepted.cancel()
	host.markPromptStarted(accepted.attempt, accepted.request.acpConn, accepted.request.sessionID, 1, "viewer-1")
	exit := &agentStateProbeExit{attempt: accepted.attempt, budgetExpired: true, reqID: accepted.reqID, info: promptStartInfo{
		startedAt: accepted.attempt.startedAt, timeout: accepted.timeout, viewerID: accepted.viewerID,
		recovery: host.captureCrashRecoveryPrerequisites(),
	}}
	switch owner {
	case "user-cancel":
		host.CancelPrompt()
	case "deadline":
		parent.expired.Store(true)
		close(parent.done)
		<-accepted.ctx.Done()
	case "terminal":
		host.finishPromptCancelled(accepted.attempt, accepted.reqID, exit.info)
	}
	host.evictionDecisionMu.Lock()
	resume := host.settleAgentStateProbeOwnerLocked(process, exit)
	host.evictionDecisionMu.Unlock()
	if resume != (owner == "user-cancel" || owner == "terminal") {
		t.Fatal("late owner changed the original-session resume decision")
	}
	if peer.RequestCount() != 0 {
		t.Fatal("late ownership settlement invoked ACP")
	}
	if owner == "none" {
		if accepted.attempt.isTerminal() {
			t.Fatal("budget helper invented a terminal verdict without an owner")
		}
		return
	}
	want, wantStatus := "cancelled", HostReady
	if owner == "deadline" {
		want, wantStatus = fatalErrorStopReason, HostError
	}
	expectCompletion(t, completed, want, time.Second, "late owner did not publish completion")
	if host.Status() != wantStatus {
		t.Fatal("late ownership settlement lost its status")
	}
	if owner == "deadline" && host.process != nil {
		t.Fatal("deadline left the exited process available for a later restart")
	}
	assertNoSecondCompletion(t, completed)
}

func TestAgentStateDelayedCleanupKeepsExitOwnership(t *testing.T) {
	for _, owner := range []string{"none", "user-cancel", "deadline", "checkpoint"} {
		t.Run(owner, func(t *testing.T) { exerciseAgentStateDelayedCleanup(t, owner) })
	}
}

func exerciseAgentStateDelayedCleanup(t *testing.T, owner string) {
	t.Helper()
	host, process, original := newAgentStateCleanupHost(t)
	entered, stopChild := delayAgentStateProbeCleanup(t, host)
	replacement, starts, completed := startAgentStateObservedRecovery(t, host, process)
	parent := &agentStateDeadlineContext{Context: context.Background(), done: make(chan struct{})}
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(parent, json.RawMessage(`"delayed-cleanup"`), promptRetryParams(), "viewer-1", false)
	}()
	waitForAgentStateProbe(t, entered)
	checkpoint := make(chan CheckpointRolloverResult, 1)
	if owner == "checkpoint" {
		// Checkpoint wins before the actual exit: its existing actor owns the
		// close/stop/resume while the independently held probe cleans up.
		go func() {
			result, _ := host.CheckpointRollover(context.Background(), time.Millisecond)
			checkpoint <- result
		}()
	} else {
		close(process.waitCh)
		waitFor(t, time.Second, func() bool {
			host.mu.RLock()
			host.promptMu.Lock()
			probe := host.promptAttempt.stateProbe
			observed := probe != nil && probe.exitObserved
			host.promptMu.Unlock()
			host.mu.RUnlock()
			return observed
		})
		interruptAgentStateDelayedOwner(t, host, parent, owner)
	}
	want := fatalErrorStopReason
	if owner == "user-cancel" {
		want = "cancelled"
	} else if owner == "checkpoint" {
		want = checkpointPreemptedStopReason
	}
	expectCompletion(t, completed, want, 4*time.Second, "delayed probe cleanup lost terminal ownership")
	stopChild()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("probe did not return after its inherited stdout was released")
	}
	if original.promptCalls.Load() != 0 {
		t.Fatal("delayed cleanup sent an uninvoked prompt")
	}
	assertAgentStateDelayedOutcome(t, host, replacement, starts, completed, checkpoint, owner)
}

func interruptAgentStateDelayedOwner(t *testing.T, host *SessionHost, parent *agentStateDeadlineContext, owner string) {
	t.Helper()
	if owner == "user-cancel" {
		host.CancelPrompt()
	} else if owner == "deadline" {
		attempt, ok := host.activePromptAttempt()
		if !ok {
			t.Fatal("deadline lost the active preflight attempt")
		}
		parent.expired.Store(true)
		close(parent.done)
		<-attempt.ctx.Done()
	}
}

func assertAgentStateDelayedOutcome(t *testing.T, host *SessionHost, replacement *fakeACPServer, starts *atomic.Int32, completed <-chan string, checkpoint <-chan CheckpointRolloverResult, owner string) {
	t.Helper()
	if owner == "checkpoint" {
		select {
		case result := <-checkpoint:
			if result.State != "completed" {
				t.Fatal("checkpoint did not retain strict resume ownership")
			}
		case <-time.After(time.Second):
			t.Fatal("checkpoint did not finish")
		}
	}
	if owner == "user-cancel" || owner == "checkpoint" {
		waitFor(t, 3*time.Second, func() bool { return host.loadMirroredStatus() == HostReady })
		if starts.Load() != 1 {
			t.Fatal("control owner did not resume the chat exactly once")
		}
		assertAgentStateNoReplayAndFollowup(t, host, replacement, completed, true)
	} else {
		status, _, detail := host.currentSessionState()
		if status != HostError || starts.Load() != 0 {
			t.Fatal("bounded failure or deadline lost its terminal runtime status")
		}
		if owner == "none" && detail != "state_probe_interruption_timeout: phase=prompt" {
			t.Fatal("budget failure lost its fixed bounded diagnosis")
		}
	}
	assertAgentStateCrashNotice(t, host, false, false)
	assertNoSecondCompletion(t, completed)
}

func newAgentStateCleanupHost(t *testing.T) (*SessionHost, *fakeAgentProcess, *fakeACPServer) {
	t.Helper()
	host := newRecoveryTestHost(t, 5*time.Second)
	host.config.PromptTimeout = time.Minute
	t.Cleanup(host.Stop)
	process, reader, writer := newFakeAgentProcess(time.Now().Add(-10*time.Second), true)
	original := newFakeACPServer(true, false)
	original.serve(reader, writer)
	t.Cleanup(func() { reader.Close(); writer.Close(); process.stdin.Close(); process.stdout.Close() })
	host.mu.Lock()
	host.process, host.agentType = process, "claude-code"
	host.acpConn = acpsdk.NewClientSideConnection(&sessionHostClient{host: host}, process.Stdin(), process.Stdout())
	host.setSessionIDLocked("acp-session-1")
	host.agentSupportsLoadSession = true
	host.setStatusLocked(HostReady)
	host.mu.Unlock()
	return host, process, original
}

func delayAgentStateProbeCleanup(t *testing.T, host *SessionHost) (string, func()) {
	t.Helper()
	dir := t.TempDir()
	entered, pidPath := filepath.Join(dir, "entered"), filepath.Join(dir, "stdout-child")
	host.stateCheck = &agentStateCheck{process: ProcessConfig{AcpArgs: []string{"-e", `
const fs=require('fs');
const child=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000);setTimeout(()=>process.exit(0),15000)'],{stdio:['ignore',1,2]});
fs.writeFileSync(process.argv[1],String(child.pid));
fs.writeFileSync(process.argv[2],'entered');
setInterval(()=>{},1000);`, pidPath, entered}}, timeout: time.Second, folder: "Claude/projects"}
	var stopped sync.Once
	stop := func() {
		stopped.Do(func() {
			data, err := os.ReadFile(pidPath)
			if os.IsNotExist(err) {
				return
			}
			pid, err := strconv.Atoi(string(data))
			if err != nil || pid <= 1 {
				t.Error("invalid test stdout-child identity")
				return
			}
			_ = syscall.Kill(pid, syscall.SIGKILL)
			// os/exec reaps the probe parent; the container subreaper owns its
			// orphaned stdout child. Confirm that child is removed as well.
			waitFor(t, 2*time.Second, func() bool { return syscall.Kill(pid, 0) == syscall.ESRCH })
		})
	}
	t.Cleanup(stop)
	return entered, stop
}
