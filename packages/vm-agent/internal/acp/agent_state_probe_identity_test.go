package acp

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestAgentStateProbeOwnerIgnoresRetiredIdentity(t *testing.T) {
	for _, stale := range []string{"attempt", "process"} {
		t.Run(stale, func(t *testing.T) { exerciseAgentStateRetiredProbeIdentity(t, stale) })
	}
}

func exerciseAgentStateRetiredProbeIdentity(t *testing.T, stale string) {
	t.Helper()
	host, peer := newPromptRetryTestHost(t, promptRetryScript{})
	process, _, _ := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, true)
	accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`"old-owner"`), promptRetryParams(), "viewer-1", false, "", nil)
	if !ok {
		t.Fatal("original prompt was not admitted")
	}
	defer accepted.cancel()
	exit := &agentStateProbeExit{attempt: accepted.attempt, budgetExpired: true}
	current := accepted
	if stale == "attempt" {
		host.finishPromptCancelled(accepted.attempt, accepted.reqID, promptStartInfo{})
		current, ok = host.AcceptPrompt(context.Background(), json.RawMessage(`"new-owner"`), promptRetryParams(), "viewer-1", false, "", nil)
		if !ok {
			t.Fatal("replacement prompt was not admitted")
		}
		defer current.cancel()
	} else {
		replacement, _, _ := newFakeAgentProcess(time.Now(), true)
		host.mu.Lock()
		host.process = replacement
		host.mu.Unlock()
	}
	host.markPromptStarted(current.attempt, current.request.acpConn, current.request.sessionID, 1, "viewer-1")
	host.evictionDecisionMu.Lock()
	resumed := host.settleAgentStateProbeOwnerLocked(process, exit)
	host.evictionDecisionMu.Unlock()
	if resumed || current.attempt.isTerminal() || host.Status() != HostPrompting || peer.RequestCount() != 0 {
		t.Fatal("an old probe exit changed a different runtime or prompt")
	}
}

func TestAgentStateProbeChecksOnlyCurrentRequestFiles(t *testing.T) {
	for _, stale := range []string{"none", "connection", "session"} {
		t.Run(stale, func(t *testing.T) { exerciseAgentStateCurrentRequestFiles(t, stale) })
	}
}

func exerciseAgentStateCurrentRequestFiles(t *testing.T, stale string) {
	t.Helper()
	host, _ := newPromptRetryTestHost(t, promptRetryScript{})
	armRecoverablePrompt(t, host, "claude-code", 10*time.Second, true)
	marker := filepath.Join(t.TempDir(), "actual-node-check")
	host.stateCheck = &agentStateCheck{process: ProcessConfig{AcpArgs: []string{"-e", `require('fs').writeFileSync(process.argv[1],'checked');process.stdout.write('ok')`, marker}}, timeout: time.Second, folder: "Claude/projects"}
	accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`"request-identity"`), promptRetryParams(), "viewer-1", false, "", nil)
	if !ok {
		t.Fatal("prompt was not admitted")
	}
	defer accepted.cancel()
	request := accepted.request
	if stale == "connection" {
		request.acpConn = nil
	} else if stale == "session" {
		request.sessionID = "other-synthetic-session"
	}
	checkErr := host.checkPromptAgentState(accepted.ctx, request, accepted.attempt, accepted.reqID, promptStartInfo{})
	if (stale == "none" && checkErr != nil) || (stale != "none" && !errors.Is(checkErr, errPromptRuntimeRetired)) {
		t.Fatal("request identity change did not refuse the retired runtime distinctly")
	}
	_, err := os.Stat(marker)
	if (err == nil) != (stale == "none") {
		t.Fatal("current request did not check files, or a stale request started Node I/O")
	}
}

func TestAgentStateProbeExitPreservesRuntimeOwner(t *testing.T) {
	for _, status := range []SessionHostStatus{HostStarting, HostError, HostStopped} {
		t.Run(string(status), func(t *testing.T) {
			host, _ := newPromptRetryTestHost(t, promptRetryScript{})
			process, _, _ := armRecoverablePrompt(t, host, "claude-code", 10*time.Second, true)
			accepted, ok := host.AcceptPrompt(context.Background(), json.RawMessage(`"runtime-owner"`), promptRetryParams(), "viewer-1", false, "", nil)
			if !ok {
				t.Fatal("prompt was not admitted")
			}
			defer accepted.cancel()
			cancelled := false
			accepted.attempt.stateProbe = &agentStateProbe{process: process, cancel: func() { cancelled = true }, timeout: time.Millisecond}
			host.setStatus(status, "runtime owner")
			if exit := host.interruptAgentStateProbeForExit(process, false); exit != nil || cancelled || accepted.attempt.guardedCancel.Load() || host.Status() != status {
				t.Fatal("probe exit stole a different runtime owner's state")
			}
		})
	}
}
