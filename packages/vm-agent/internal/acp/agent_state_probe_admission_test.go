package acp

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestAgentStateExitCancellationCannotAdmitOnDeadPeer(t *testing.T) {
	for _, mode := range []string{"callback", "cached-ready", "cached-connection"} {
		t.Run(mode, func(t *testing.T) { exerciseAgentStateExitAdmission(t, mode) })
	}
}

func exerciseAgentStateExitAdmission(t *testing.T, mode string) {
	t.Helper()
	host, _ := newPromptRetryTestHost(t, promptRetryScript{})
	process, _, _ := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, true)
	host.config.RecoveryWatchdogTimeout = 5 * time.Second
	host.config.PromptTimeout = time.Minute
	dir := t.TempDir()
	entered := filepath.Join(dir, "entered")
	host.stateCheck = &agentStateCheck{process: ProcessConfig{AcpArgs: []string{"-e", `require('fs').writeFileSync(process.argv[1],'entered');setInterval(()=>{},1000)`, entered}}, timeout: 5 * time.Second, folder: "Claude/projects"}
	replacement, _, completed := startAgentStateObservedRecovery(t, host, process)
	priorComplete := host.config.OnPromptComplete
	admission := make(chan bool, 1)
	var observed atomic.Bool
	host.config.OnPromptComplete = func(reason string, err error) {
		if observed.CompareAndSwap(false, true) && mode == "callback" {
			tryAgentStateProbeAdmission(host, context.Background(), admission)
		}
		priorComplete(reason, err)
	}
	var stale *agentStateAdmissionContext
	if mode != "callback" {
		stale = &agentStateAdmissionContext{Context: context.Background(), entered: make(chan struct{}), release: make(chan struct{})}
		t.Cleanup(stale.unblock)
		go tryAgentStateProbeAdmission(host, stale, admission)
		select {
		case <-stale.entered:
		case <-time.After(time.Second):
			t.Fatal("competing admission did not cache the original Ready connection")
		}
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(context.Background(), json.RawMessage(`"dead-peer-admission"`), promptRetryParams(), "viewer-1", false)
	}()
	waitForAgentStateProbe(t, entered)
	cancelEntered, release := make(chan struct{}), make(chan struct{})
	host.promptMu.Lock()
	probe := host.promptAttempt.stateProbe
	originalCancel := probe.cancel
	probe.cancel = func() { close(cancelEntered); <-release; originalCancel() }
	host.promptMu.Unlock()
	var released sync.Once
	unblockMonitor := func() { released.Do(func() { close(release) }) }
	t.Cleanup(unblockMonitor)
	close(process.waitCh)
	select {
	case <-cancelEntered:
	case <-time.After(time.Second):
		t.Fatal("monitor did not claim the actual probe exit")
	}
	host.CancelPrompt()
	expectCompletion(t, completed, "cancelled", time.Second, "cancellation did not settle the real Run")
	if host.Status() != HostStarting || replacement.promptCalls.Load() != 0 {
		t.Fatal("cancellation released the monitor's terminal activity fence")
	}
	if mode == "cached-connection" {
		unblockMonitor()
		waitFor(t, 3*time.Second, func() bool { return host.loadMirroredStatus() == HostReady })
	}
	if stale != nil {
		stale.unblock()
	}
	select {
	case admitted := <-admission:
		if admitted {
			t.Fatal("completion callback admitted another request on the dead peer")
		}
	case <-time.After(time.Second):
		t.Fatal("completion callback did not exercise admission")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("cancelled Run remained blocked")
	}
}

func tryAgentStateProbeAdmission(host *SessionHost, ctx context.Context, result chan<- bool) {
	accepted, ok := host.AcceptPrompt(ctx, json.RawMessage(`"competing-admission"`), promptRetryParams(), "viewer-1", false, "", nil)
	result <- ok
	if ok {
		accepted.Abort(errors.New("unexpected test admission cleanup"))
	}
}

type agentStateAdmissionContext struct {
	context.Context
	entered, release chan struct{}
	enter, leave     sync.Once
}

func (c *agentStateAdmissionContext) Deadline() (time.Time, bool) {
	c.enter.Do(func() { close(c.entered); <-c.release })
	return time.Time{}, false
}

func (c *agentStateAdmissionContext) unblock() { c.leave.Do(func() { close(c.release) }) }
