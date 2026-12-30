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

// The parent deadline is released at a filesystem barrier, not after a timing guess.
type agentStateDeadlineContext struct {
	context.Context
	done      chan struct{}
	expired   atomic.Bool
	childDone <-chan struct{}
}

func (c *agentStateDeadlineContext) Done() <-chan struct{} { return c.done }
func (c *agentStateDeadlineContext) Err() error {
	if c.expired.Load() {
		return context.DeadlineExceeded
	}
	return nil
}

func TestAgentStateProbeInterruptionKeepsPendingNote(t *testing.T) {
	for _, timeout := range []bool{false, true} {
		t.Run(map[bool]string{false: "cancel", true: "deadline"}[timeout], func(t *testing.T) {
			exerciseAgentStateProbeInterruption(t, timeout)
		})
	}
}

func exerciseAgentStateProbeInterruption(t *testing.T, timeout bool) {
	t.Helper()
	host, peer := newPromptRetryTestHost(t, promptRetryScript{})
	entered := filepath.Join(t.TempDir(), "probe-entered")
	host.stateCheck = &agentStateCheck{process: ProcessConfig{
		AcpCommand: "node", AcpArgs: []string{"-e", `require('fs').writeFileSync(process.argv[1],'entered');setInterval(()=>{},1000)`, entered},
	}, timeout: time.Minute, folder: "Claude/projects"}
	parent, terminal, done := startAgentStateInterruptedPrompt(t, host)
	waitForAgentStateProbe(t, entered)
	interruptAgentStatePrompt(host, parent, timeout)
	assertAgentStateInterruptedPrompt(t, host, peer, done, terminal, timeout)
}

func TestAgentStatePersistenceInterruptionKeepsPendingNote(t *testing.T) {
	for _, timeout := range []bool{false, true} {
		t.Run(map[bool]string{false: "cancel", true: "deadline"}[timeout], func(t *testing.T) {
			exerciseAgentStatePersistenceInterruption(t, timeout)
		})
	}
}

func exerciseAgentStatePersistenceInterruption(t *testing.T, timeout bool) {
	t.Helper()
	host, peer := newPromptRetryTestHost(t, promptRetryScript{})
	entered, release := make(chan struct{}), make(chan struct{})
	host.config.OnTurnStarted = func() { close(entered); <-release }
	parent, terminal, done := startAgentStateInterruptedPrompt(t, host)
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("turn persistence callback did not run")
	}
	startedBeforePersistence := host.Status() == HostPrompting
	interruptAgentStatePrompt(host, parent, timeout)
	close(release)
	assertAgentStateInterruptedPrompt(t, host, peer, done, terminal, timeout)
	if startedBeforePersistence {
		t.Fatal("prompting was published before turn persistence completed")
	}
}

func TestAgentStatePromptPublicationRejectsSettledAttempt(t *testing.T) {
	host, peer := newPromptRetryTestHost(t, promptRetryScript{})
	accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`1`), promptRetryParams(), "control-plane", false, "", nil)
	if !ok {
		t.Fatal("prompt was not admitted")
	}
	defer accepted.cancel()
	// Hold the existing publication lock while completion wins the existing
	// terminal arbiter. The delayed status writer must observe that verdict.
	host.mu.Lock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.markPromptStarted(accepted.attempt, accepted.request.acpConn, accepted.request.sessionID, 1, "control-plane")
	}()
	if !accepted.attempt.complete(host, fatalErrorStopReason, context.DeadlineExceeded) {
		host.mu.Unlock()
		t.Fatal("terminal completion did not win")
	}
	// A cancellation can finish back at ready. Keep this valid start status so
	// a status-only refusal cannot conceal a missing terminal-arbiter guard.
	host.setStatusLocked(HostReady)
	host.mu.Unlock()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("status publication deadlocked with completion")
	}
	if host.Status() != HostReady || peer.RequestCount() != 0 {
		t.Fatal("delayed prompting publication overwrote the terminal verdict")
	}
}

func TestAgentStatePromptPublicationPreservesRuntimeOwner(t *testing.T) {
	for _, status := range []SessionHostStatus{HostStarting, HostError, HostStopped} {
		t.Run(string(status), func(t *testing.T) {
			host, peer := newPromptRetryTestHost(t, promptRetryScript{})
			accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`1`), promptRetryParams(), "control-plane", false, "", nil)
			if !ok {
				t.Fatal("prompt was not admitted")
			}
			defer accepted.cancel()
			// The runtime owner changes status before publishing completion.
			host.setStatus(status, "runtime owner")
			if host.markPromptStarted(accepted.attempt, accepted.request.acpConn, accepted.request.sessionID, 1, "control-plane") {
				t.Fatal("old prompt stole the runtime owner's status")
			}
			if host.Status() != status || peer.RequestCount() != 0 {
				t.Fatal("publication changed the owned runtime state")
			}
		})
	}
}

func startAgentStateInterruptedPrompt(t *testing.T, host *SessionHost) (*agentStateDeadlineContext, <-chan string, <-chan struct{}) {
	t.Helper()
	host.config.PromptTimeout = time.Minute
	host.SetNextPromptNote("pending instructions", true)
	parent := &agentStateDeadlineContext{Context: context.Background(), done: make(chan struct{})}
	terminal := make(chan string, 1)
	host.config.OnPromptComplete = func(reason string, _ error) { terminal <- reason }
	accepted, ok := host.AcceptPrompt(parent, json.RawMessage(`1`), promptRetryParams(), "control-plane", false, "", nil)
	if !ok {
		t.Fatal("prompt was not admitted")
	}
	parent.childDone = accepted.ctx.Done()
	done := make(chan struct{})
	go func() { defer close(done); accepted.Run() }()
	t.Cleanup(accepted.cancel)
	return parent, terminal, done
}

func interruptAgentStatePrompt(host *SessionHost, parent *agentStateDeadlineContext, timeout bool) {
	if timeout {
		parent.expired.Store(true)
		close(parent.done)
		// WithTimeout propagates a custom parent's cancellation asynchronously.
		// Hold the I/O barrier until the actual prompt context observes it.
		<-parent.childDone
	} else {
		host.CancelPrompt()
	}
}

func assertAgentStateInterruptedPrompt(t *testing.T, host *SessionHost, peer *promptRetryFakeAgent, done <-chan struct{}, terminal <-chan string, timeout bool) {
	t.Helper()
	wantReason := "cancelled"
	if timeout {
		wantReason = fatalErrorStopReason
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("probe interruption did not release Run")
	}
	select {
	case reason := <-terminal:
		if reason != wantReason {
			t.Fatalf("terminal reason=%s want=%s", reason, wantReason)
		}
	case <-time.After(time.Second):
		t.Fatal("interrupted prompt did not complete")
	}
	if peer.RequestCount() != 0 || host.nextPromptNote.Load() == nil || host.Status() == HostPrompting {
		t.Fatal("interrupted probe invoked ACP, consumed its note, or restored prompting")
	}
	if timeout && host.Status() != HostError {
		t.Fatal("deadline did not retain the terminal error status")
	}
}

func waitForAgentStateProbe(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("real Node probe never reached its filesystem barrier")
}
