package acp

import (
	"context"
	"encoding/json"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

func TestAgentStateProbeCheckpointKeepsRolloverOwnership(t *testing.T) {
	host := newRecoveryTestHost(t, time.Second)
	defer host.Stop()
	oldProc, reader, writer := newFakeAgentProcess(time.Now().Add(-10*time.Second), true)
	methods := serveCheckpointACP(t, reader, writer)
	host.mu.Lock()
	host.process = oldProc
	host.acpConn = acpsdk.NewClientSideConnection(&sessionHostClient{host: host}, oldProc.Stdin(), oldProc.Stdout())
	host.agentType = "claude-code"
	host.setSessionIDLocked("acp-session-1")
	host.agentSupportsLoadSession = true
	host.setStatusLocked(HostReady)
	host.mu.Unlock()
	entered := filepath.Join(t.TempDir(), "probe-entered")
	host.stateCheck = &agentStateCheck{process: ProcessConfig{AcpArgs: []string{"-e", `require('fs').writeFileSync(process.argv[1],'entered');setInterval(()=>{},1000)`, entered}}, timeout: time.Minute, folder: "Claude/projects"}
	var starts atomic.Int32
	completed := startRecoveryMonitor(t, host, oldProc, "claude-code", countingSpawn(t, &starts))
	host.SetNextPromptNote("pending instructions", true)
	done := make(chan struct{})
	go func() {
		defer close(done)
		host.HandlePrompt(context.Background(), json.RawMessage(`"checkpoint"`), promptRetryParams(), "viewer-1", false)
	}()
	waitForAgentStateProbe(t, entered)
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	result, err := host.CheckpointRollover(ctx, time.Second)
	if err != nil || result.State != "completed" || result.Forced || result.ACPSessionID != "acp-session-1" {
		t.Fatalf("checkpoint result=%+v error=%v; want graceful strict same-session completion", result, err)
	}
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("checkpoint did not release preflight")
	}
	expectCompletion(t, completed, checkpointPreemptedStopReason, time.Second, "checkpoint verdict missing")
	if starts.Load() != 1 || host.nextPromptNote.Load() == nil {
		t.Fatal("checkpoint failed to restart or consumed uninvoked prompt note")
	}
	for len(methods) > 0 {
		if <-methods == acpsdk.AgentMethodSessionPrompt {
			t.Fatal("checkpoint preflight invoked ACP")
		}
	}
	assertNoSecondCompletion(t, completed)
}
