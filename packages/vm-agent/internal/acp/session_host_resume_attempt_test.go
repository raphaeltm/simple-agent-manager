package acp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRestoreAgentAttemptOwnershipSurvivesReadyRetryAndClearsOnDifferentSelection(t *testing.T) {
	installFakeAgentBinary(t, "claude-agent-acp")
	keyServer := newAgentKeyServer(t, 0)
	remote := newFakeACPServer(true, false)
	host := newRestoreTestHost(t, keyServer.URL, remote, nil)
	defer host.Stop()
	if host.OwnsResumeAttempt("") {
		t.Fatal("empty attempt acquired ownership")
	}
	if err := host.RestoreAgentAttempt(context.Background(), "claude-code", "acp-session-1", "attempt-first"); err != nil {
		t.Fatal(err)
	}
	if !host.OwnsResumeAttempt("attempt-first") || host.OwnsResumeAttempt("attempt-other") {
		t.Fatal("actual selection did not bind exactly its owning attempt")
	}
	if err := host.RestoreAgentAttempt(context.Background(), "claude-code", "acp-session-1", "attempt-retry"); err != nil {
		t.Fatal(err)
	}
	if !host.OwnsResumeAttempt("attempt-first") || host.OwnsResumeAttempt("attempt-retry") {
		t.Fatal("idempotent ready retry stole ownership")
	}
	if remote.loadSessionCalls.Load() != 1 || remote.newSessionCalls.Load() != 0 {
		t.Fatal("ready retry restarted or forked the agent")
	}
	// An ordinary new selection has no cleanup authority from the previous
	// attempt, even if its later install or credential I/O cannot complete.
	host.SelectAgent(context.Background(), "codex")
	if host.OwnsResumeAttempt("attempt-first") {
		t.Fatal("different ordinary selection retained stale cleanup authority")
	}
}

func TestRestoreAgentAttemptPendingDuplicateDoesNotStealOwnership(t *testing.T) {
	installFakeAgentBinary(t, "claude-agent-acp")
	entered, release := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.URL.Path, "/agent-key") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		close(entered)
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"apiKey":"test-api-key","credentialKind":"api-key"}`))
	}))
	defer server.Close()
	remote := newFakeACPServer(true, false)
	host := newRestoreTestHost(t, server.URL, remote, nil)
	defer host.Stop()
	done := make(chan error, 1)
	go func() {
		done <- host.RestoreAgentAttempt(context.Background(), "claude-code", "acp-session-1", "attempt-first")
	}()
	<-entered
	// Selection ownership must already exist before the first external await.
	if !host.OwnsResumeAttempt("attempt-first") {
		close(release)
		<-done
		t.Fatal("pending startup did not acquire ownership before I/O")
	}
	duplicate := host.RestoreAgentAttempt(context.Background(), "claude-code", "acp-session-1", "attempt-duplicate")
	owned := host.OwnsResumeAttempt("attempt-first") && !host.OwnsResumeAttempt("attempt-duplicate")
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if duplicate == nil {
		t.Error("pending duplicate reported a ready session")
	}
	if !owned || !host.OwnsResumeAttempt("attempt-first") {
		t.Fatal("pending duplicate stole startup ownership")
	}
	if remote.loadSessionCalls.Load() != 1 || remote.newSessionCalls.Load() != 0 {
		t.Fatal("duplicate created more than one agent selection")
	}
}

func TestRestoreAgentAttemptStopTerminatesTheSelectedProcess(t *testing.T) {
	installFakeAgentBinary(t, "claude-agent-acp")
	keyServer := newAgentKeyServer(t, 0)
	remote := newFakeACPServer(true, false)
	var process *fakeAgentProcess
	host := newRestoreTestHost(t, keyServer.URL, remote, func(spawned *fakeAgentProcess) { process = spawned })
	defer host.Stop()
	if err := host.RestoreAgentAttempt(context.Background(), "claude-code", "acp-session-1", "attempt-first"); err != nil {
		t.Fatal(err)
	}
	if process == nil || process.stopCount.Load() != 0 || !host.OwnsResumeAttempt("attempt-first") {
		t.Fatal("restore did not establish its live owned process")
	}
	host.Stop()
	if process.stopCount.Load() != 1 || host.Status() != HostStopped {
		t.Fatal("Stop did not terminate the attempt's selected process")
	}
}

func TestStopResumeAttemptRefusesOwnershipReplacedAfterObservation(t *testing.T) {
	installFakeAgentBinary(t, "claude-agent-acp")
	keyServer := newAgentKeyServer(t, 0)
	remote := newFakeACPServer(true, false)
	var processes []*fakeAgentProcess
	host := newRestoreTestHost(t, keyServer.URL, remote, func(process *fakeAgentProcess) { processes = append(processes, process) })
	defer host.Stop()
	if err := host.RestoreAgentAttempt(context.Background(), "claude-code", "acp-session-1", "attempt-old"); err != nil {
		t.Fatal(err)
	}
	if !host.OwnsResumeAttempt("attempt-old") {
		t.Fatal("old observation was not live")
	}
	// This is the check/act gap: an error writer makes another actual selection
	// legitimate after cleanup observed the old owner, but before conditional Stop.
	host.failAgentSelection("claude-code", "test_selection_failure", "retryable test failure", errors.New("test failure"))
	if err := host.RestoreAgentAttempt(context.Background(), "claude-code", "acp-session-1", "attempt-new"); err != nil {
		t.Fatal(err)
	}
	if len(processes) != 2 || processes[0].stopCount.Load() != 1 || processes[1].stopCount.Load() != 0 {
		t.Fatal("new selection did not replace the old process")
	}
	if host.StopResumeAttempt("attempt-old") {
		t.Error("stale ownership observation authorized cleanup of a successor")
	}
	if !host.OwnsResumeAttempt("attempt-new") || host.Status() != HostReady || host.lifecycleContext().Err() != nil || processes[1].stopCount.Load() != 0 {
		t.Fatal("conditional Stop damaged the newer ready process")
	}
	if remote.loadSessionCalls.Load() != 2 || remote.newSessionCalls.Load() != 0 {
		t.Fatal("new selection did not preserve the exact ACP conversation")
	}
}

func TestStopResumeAttemptRetiresBeforeBlockingCleanupAndRejectsLateSelections(t *testing.T) {
	installFakeAgentBinary(t, "claude-agent-acp")
	keyServer := newAgentKeyServer(t, 0)
	remote := newFakeACPServer(true, false)
	var processes []*fakeAgentProcess
	host := newRestoreTestHost(t, keyServer.URL, remote, func(process *fakeAgentProcess) { processes = append(processes, process) })
	defer host.Stop()
	if err := host.RestoreAgentAttempt(context.Background(), "claude-code", "acp-session-1", "attempt-owner"); err != nil {
		t.Fatal(err)
	}
	// Stop's prompt cleanup takes this lock after the atomic ownership decision.
	// Holding it exposes the window after retirement but before slow Stop cleanup.
	host.promptMu.Lock()
	done := make(chan bool, 1)
	go func() { done <- host.StopResumeAttempt("attempt-owner") }()
	select {
	case <-host.lifecycleContext().Done():
	case <-time.After(time.Second):
		host.promptMu.Unlock()
		<-done
		t.Fatal("conditional Stop did not irreversibly retire before blocking cleanup")
	}
	sameErr := host.RestoreAgentAttempt(context.Background(), "claude-code", "acp-session-1", "late-same")
	differentErr := host.RestoreAgentAttempt(context.Background(), "codex", "acp-session-1", "late-different")
	ownerUnchanged := host.OwnsResumeAttempt("attempt-owner")
	agentUnchanged := host.AgentType() == "claude-code"
	stopsBeforeCleanup := processes[0].stopCount.Load()
	spawnsBeforeCleanup := len(processes)
	host.promptMu.Unlock()
	if !<-done {
		t.Error("matching cleanup did not win its ownership decision")
	}
	if sameErr == nil || differentErr == nil {
		t.Error("retired host accepted a late selection")
	}
	if !ownerUnchanged || !agentUnchanged || stopsBeforeCleanup != 0 || spawnsBeforeCleanup != 1 {
		t.Error("late selection mutated a retired host before Stop cleanup")
	}
	if host.Status() != HostStopped || processes[0].stopCount.Load() != 1 {
		t.Fatal("winning cleanup did not terminate exactly its selected process")
	}
}

func TestRestoreAgentAttemptLoadsCanonicalWorktreeCwd(t *testing.T) {
	installFakeAgentBinary(t, "claude-agent-acp")
	keyServer := newAgentKeyServer(t, 0)
	remote := newFakeACPServer(true, false)
	remote.loadSessionParams = make(chan json.RawMessage, 1)
	host := newRestoreTestHost(t, keyServer.URL, remote, nil)
	const worktree = "/workspaces/project/.worktrees/review-branch"
	host.config.ContainerWorkDir = worktree
	defer host.Stop()
	if err := host.RestoreAgentAttempt(context.Background(), "claude-code", "acp-session-1", "worktree-attempt"); err != nil {
		t.Fatal(err)
	}
	select {
	case raw := <-remote.loadSessionParams:
		var request struct {
			Cwd       string `json:"cwd"`
			SessionID string `json:"sessionId"`
		}
		if err := json.Unmarshal(raw, &request); err != nil {
			t.Fatal(err)
		}
		if request.Cwd != worktree || request.SessionID != "acp-session-1" {
			t.Fatalf("LoadSession changed canonical cwd or native identity: %+v", request)
		}
	case <-time.After(time.Second):
		t.Fatal("restore did not reach actual ACP LoadSession")
	}
	if remote.newSessionCalls.Load() != 0 {
		t.Fatal("worktree restore forked a fresh ACP session")
	}
}
