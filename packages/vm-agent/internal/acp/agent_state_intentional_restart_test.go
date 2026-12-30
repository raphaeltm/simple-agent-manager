package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

func TestAgentStateIntentionalRestartBeforeInvocationSettles(t *testing.T) {
	for _, phase := range []string{"probe-before-replacement", "probe-after-replacement", "before-publication", "run-after-replacement", "credential-rotation", "control-plane-followup"} {
		t.Run(phase, func(t *testing.T) { exerciseAgentStateIntentionalRestart(t, phase) })
	}
}

func exerciseAgentStateIntentionalRestart(t *testing.T, phase string) {
	t.Helper()
	host := newRecoveryTestHost(t, 3*time.Second)
	t.Cleanup(host.Stop)
	process := newAgentStateKernelProcess(t)
	script := promptRetryScript{}
	replyRelease := make(chan struct{})
	t.Cleanup(func() { close(replyRelease) })
	if phase == "control-plane-followup" {
		process.stopEntered, process.stopRelease = make(chan struct{}), make(chan struct{})
		t.Cleanup(process.unblockStop)
		script.responses = []promptRetryResponse{{beforeReply: func(*promptRetryFakeAgent) { <-replyRelease }}}
	}
	oldPeer := &promptRetryFakeAgent{t: t, reader: bufio.NewReader(agentStateKernelReader{process.agentInput}), writer: agentStateKernelWriter{process.agentOutput}, script: script}
	go oldPeer.Serve()
	host.mu.Lock()
	host.process = process
	host.acpConn = acpsdk.NewClientSideConnection(&sessionHostClient{host: host}, process.Stdin(), process.Stdout())
	host.agentType = "claude-code"
	host.agentSupportsLoadSession = true
	host.setSessionIDLocked("acp-session-1")
	host.setStatusLocked(HostReady)
	host.mu.Unlock()
	replacement, starts, completed := startAgentStateIntentionalMonitor(t, host, process)
	var stopDone <-chan struct{}
	if phase == "control-plane-followup" {
		stopDone = beginAgentStateControlPlaneStop(t, host, process, oldPeer, completed)
	}
	dir := t.TempDir()
	entered, release := filepath.Join(dir, "entered"), filepath.Join(dir, "release")
	host.stateCheck = &agentStateCheck{process: ProcessConfig{AcpArgs: []string{"-e", `
const fs=require('fs');fs.writeFileSync(process.argv[1],'entered');
while(!fs.existsSync(process.argv[2])) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
process.stdout.write('ok');`, entered, release}}, timeout: 5 * time.Second, folder: "Claude/projects"}
	t.Cleanup(func() { _ = os.WriteFile(release, nil, 0o600) })
	host.SetNextPromptNote("pending instructions", true)
	accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`"intentional-unsent"`), promptRetryParams(), "viewer-1", false, "", nil)
	if !ok {
		t.Fatal("prompt was not admitted")
	}
	done := make(chan struct{})
	run := func() { go func() { defer close(done); accepted.Run() }() }
	if phase != "before-publication" && phase != "run-after-replacement" {
		run()
		waitForAgentStateProbe(t, entered)
	}
	stopAgentStateAtPhase(t, host, process, phase, stopDone)
	runAgentStateAtRestartPhase(t, host, phase, starts, run)
	if err := os.WriteFile(release, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case reason := <-completed:
		if reason == fatalErrorStopReason {
			t.Error("intentional stop converted the unsent accepted prompt into a fatal failure")
		}
	case <-time.After(2 * time.Second):
		host.mu.RLock()
		recovering := host.crashRecoveryInProgress
		host.mu.RUnlock()
		t.Fatalf("intentional stop left an accepted unsent prompt unsettled: status=%s crashRecovery=%v restarts=%d", host.Status(), recovering, starts.Load())
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("settled unsent Run did not return")
	}
	if process.RecoveryNotify() != nil {
		t.Fatal("intentional stop registered new crash recovery for an unsent prompt")
	}
	oldRequests := oldPeer.RequestCount()
	if phase == "control-plane-followup" {
		oldRequests--
	}
	if phase == "run-after-replacement" {
		assertAgentStateNoStalePromptingControl(t, host)
	}
	assertAgentStateIntentionalRestartOutcome(t, host, oldRequests, replacement, starts, completed)
}

func beginAgentStateControlPlaneStop(t *testing.T, host *SessionHost, process *agentStateKernelProcess, oldPeer *promptRetryFakeAgent, completed <-chan string) <-chan struct{} {
	t.Helper()
	firstDone := make(chan struct{})
	go func() {
		defer close(firstDone)
		host.HandlePrompt(context.Background(), json.RawMessage(`"first"`), promptRetryParams(), "viewer-1", false)
	}()
	waitFor(t, time.Second, func() bool { return oldPeer.RequestCount() == 1 })
	stopDone := make(chan struct{})
	go func() { defer close(stopDone); host.CancelPromptFromControlPlane() }()
	select {
	case <-process.stopEntered:
	case <-time.After(time.Second):
		t.Fatal("control-plane cancel did not reach actual Stop")
	}
	expectCompletion(t, completed, "cancelled", time.Second, "first turn did not settle during Stop")
	select {
	case <-firstDone:
	case <-time.After(time.Second):
		t.Fatal("cancelled first Run did not return")
	}
	if host.Status() != HostReady {
		t.Fatal("fixture did not reach real Ready admission during Stop")
	}
	return stopDone
}

func stopAgentStateAtPhase(t *testing.T, host *SessionHost, process *agentStateKernelProcess, phase string, stopDone <-chan struct{}) {
	t.Helper()
	if phase == "control-plane-followup" {
		process.unblockStop()
		select {
		case <-stopDone:
		case <-time.After(time.Second):
			t.Fatal("control-plane Stop did not return")
		}
	} else if phase == "credential-rotation" {
		if !host.RestartAgentProcessForCredentialRotation() {
			t.Fatal("credential rotation found no running process")
		}
	} else {
		host.StopProcessForPromptCancel()
	}
}

func runAgentStateAtRestartPhase(t *testing.T, host *SessionHost, phase string, starts *atomic.Int32, run func()) {
	t.Helper()
	waitFor(t, time.Second, func() bool { return host.Status() == HostStarting })
	if phase == "before-publication" {
		run()
	} else if phase == "probe-before-replacement" || phase == "control-plane-followup" {
		if starts.Load() != 0 {
			t.Fatal("probe was not held inside the intentional restart pause")
		}
	} else {
		waitFor(t, 3*time.Second, func() bool { return host.Status() == HostReady && starts.Load() == 1 })
		if phase == "run-after-replacement" {
			run()
		}
	}
}

func assertAgentStateNoStalePromptingControl(t *testing.T, host *SessionHost) {
	t.Helper()
	host.bufMu.RLock()
	defer host.bufMu.RUnlock()
	for _, message := range host.messageBuf {
		var control struct{ Type ControlMessageType }
		if json.Unmarshal(message.Data, &control) == nil && control.Type == MsgSessionPrompting {
			t.Error("old accepted request published prompting after its replacement was ready")
		}
	}
}

func assertAgentStateIntentionalRestartOutcome(t *testing.T, host *SessionHost, oldRequests int, replacement *fakeACPServer, starts *atomic.Int32, completed <-chan string) {
	t.Helper()
	t.Cleanup(func() {
		if t.Failed() {
			host.mu.RLock()
			recovering := host.crashRecoveryInProgress
			host.mu.RUnlock()
			t.Logf("bounded outcome: status=%s crashRecovery=%v restarts=%d oldPrompts=%d replacementPrompts=%d pendingNote=%v", host.Status(), recovering, starts.Load(), oldRequests, replacement.promptCalls.Load(), host.nextPromptNote.Load() != nil)
		}
	})
	waitFor(t, 3*time.Second, func() bool { return host.Status() == HostReady })
	host.mu.RLock()
	recovering := host.crashRecoveryInProgress
	stable := host.process
	host.mu.RUnlock()
	if recovering || starts.Load() != 1 {
		t.Errorf("intentional restart changed process ownership: crashRecovery=%v restarts=%d", recovering, starts.Load())
	}
	if recovering || oldRequests != 0 || replacement.promptCalls.Load() != 0 || host.nextPromptNote.Load() == nil {
		t.Errorf("intentional restart outcome: crashRecovery=%v oldPrompts=%d replacementPrompts=%d pendingNote=%v", recovering, oldRequests, replacement.promptCalls.Load(), host.nextPromptNote.Load() != nil)
	}
	host.bufMu.RLock()
	unsent := false
	for _, message := range host.messageBuf {
		unsent = unsent || strings.Contains(string(message.Data), "Your last message was not sent.")
	}
	host.bufMu.RUnlock()
	if !unsent {
		t.Error("unsent accepted prompt had no bounded non-delivery notice")
	}
	assertNoSecondCompletion(t, completed)
	assertAgentStateNoReplayAndFollowup(t, host, replacement, completed, true)
	host.mu.RLock()
	sameProcess := host.process == stable
	host.mu.RUnlock()
	if !sameProcess || starts.Load() != 1 {
		t.Fatal("settling the old unsent prompt displaced the healthy replacement")
	}
}

type agentStateKernelProcess struct {
	*fakeAgentProcess
	input, output, agentInput, agentOutput *os.File
	stopEntered, stopRelease               chan struct{}
	stopEnter, stopLeave                   sync.Once
	stopMu                                 sync.Mutex
}

type agentStateKernelReader struct{ *os.File }

type agentStateKernelWriter struct{ *os.File }

func (w agentStateKernelWriter) Write(p []byte) (int, error) {
	n, err := w.File.Write(p)
	if errors.Is(err, os.ErrClosed) {
		return n, io.ErrClosedPipe
	}
	return n, err
}

func (r agentStateKernelReader) Read(p []byte) (int, error) {
	n, err := r.File.Read(p)
	if errors.Is(err, os.ErrClosed) {
		return n, io.EOF
	}
	return n, err
}

func newAgentStateKernelProcess(t *testing.T) *agentStateKernelProcess {
	t.Helper()
	childInput, input, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	output, childOutput, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	base, _, _ := newFakeAgentProcess(time.Now().Add(-10*time.Second), true)
	p := &agentStateKernelProcess{fakeAgentProcess: base, input: input, output: output, agentInput: childInput, agentOutput: childOutput}
	t.Cleanup(func() { _ = input.Close(); _ = output.Close(); _ = childInput.Close(); _ = childOutput.Close() })
	return p
}

func (p *agentStateKernelProcess) Stdin() io.Writer  { return p.input }
func (p *agentStateKernelProcess) Stdout() io.Reader { return p.output }
func (p *agentStateKernelProcess) Stop() error {
	if p.stopEntered != nil {
		p.stopEnter.Do(func() { close(p.stopEntered); <-p.stopRelease })
	}
	p.stopMu.Lock()
	defer p.stopMu.Unlock()
	_ = p.agentInput.Close()
	_ = p.agentOutput.Close()
	return p.fakeAgentProcess.Stop()
}

func (p *agentStateKernelProcess) unblockStop() { p.stopLeave.Do(func() { close(p.stopRelease) }) }

func startAgentStateIntentionalMonitor(t *testing.T, host *SessionHost, process agentProcess) (*fakeACPServer, *atomic.Int32, chan string) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CODEX_HOME", "")
	host.config.ContainerResolver = func() (string, error) { return "", nil }
	replacement, starts := newFakeACPServer(true, false), &atomic.Int32{}
	host.config.StartProcess = func(*agentStartup) (agentProcess, error) {
		starts.Add(1)
		next, input, output := newFakeAgentProcess(time.Now(), true)
		replacement.serve(input, output)
		return next, nil
	}
	completed := make(chan string, 4)
	host.config.OnPromptComplete = func(reason string, _ error) { completed <- reason }
	go host.monitorProcessExit(process, "claude-code", &agentCredential{credentialKind: "api-key"}, nil)
	return replacement, starts, completed
}

func TestAgentStateKernelStopProducesClassifiedBrokenPipe(t *testing.T) {
	process := newAgentStateKernelProcess(t)
	_ = process.Stop()
	_, err := process.Stdin().Write([]byte("test"))
	if err == nil || !isCrashPromptError(err) {
		t.Fatal("kernel agent-side closure did not produce a classified crash error")
	}
}
