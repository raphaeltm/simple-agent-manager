package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
)

func TestApprovedCommandScopeAuthAndRuntime(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		mutate func(*approvedHarness, *approvedCommandJob)
	}{
		{"assignment", 400, func(h *approvedHarness, j *approvedCommandJob) { j.Command.Argv = []string{"X=value"} }},
		{"setup option", 400, func(h *approvedHarness, j *approvedCommandJob) { j.Command.SetupArgv = []string{"--help"} }},
		{"wrong session", 200, func(h *approvedHarness, j *approvedCommandJob) { j.SessionID = "other" }},
		{"wrong project", 200, func(h *approvedHarness, j *approvedCommandJob) { j.ProjectID = "other" }},
		{"wrong user", 403, func(h *approvedHarness, j *approvedCommandJob) { j.UserID = "other" }},
		{"missing task id", 400, func(h *approvedHarness, j *approvedCommandJob) { j.TaskID = "" }},
		{"missing task binding", 200, func(h *approvedHarness, j *approvedCommandJob) { h.s.sessionTaskCtx = nil }},
		{"wrong task", 200, func(h *approvedHarness, j *approvedCommandJob) {
			h.s.sessionTaskCtx = map[string]taskCallbackContext{"ws:session": {TaskID: "actual", ProjectID: "project", WorkspaceID: "ws"}}
			j.TaskID = "other"
		}},
		{"Instant unsupported", 409, func(h *approvedHarness, j *approvedCommandJob) { h.s.config.Role = config.RoleStandalone }},
		{"deployment unsupported", 409, func(h *approvedHarness, j *approvedCommandJob) { h.s.config.Role = config.RoleDeployment }},
		{"missing generation", 200, func(h *approvedHarness, j *approvedCommandJob) { h.s.workspaces["ws"].CallbackToken = "" }},
		{"missing actual host", 200, func(h *approvedHarness, j *approvedCommandJob) { h.s.secretExecContextResolver = nil }},
	} {
		// The missing-generation token is built separately because the helper uses t.
		t.Run(tc.name, func(t *testing.T) {
			h := newApprovedHarness(t)
			j := h.job()
			if tc.name == "missing generation" {
				h.s.workspaces["ws"].CallbackToken = generationTestToken(t, "ws", "workspace", "", time.Hour)
			} else {
				tc.mutate(h, &j)
			}
			if rec := h.start(t, context.Background(), j); rec.Code != tc.status {
				t.Fatalf("want %d got %d: %s", tc.status, rec.Code, rec.Body.String())
			}
			h.mu.Lock()
			defer h.mu.Unlock()
			if len(h.authorizations) > 0 || len(h.finishes) > 0 {
				t.Fatal("rejected start crossed callback boundary")
			}
		})
	}
	h := newApprovedHarness(t)
	j := h.job()
	rec := h.call(t, context.Background(), http.MethodPost, "/workspaces/ws/mcp/approved-commands", j, false)
	if rec.Code != 401 {
		t.Fatalf("unauthenticated %d", rec.Code)
	}
	raw, _ := json.Marshal(j)
	bad := strings.TrimSuffix(string(raw), "}") + `,"pass":true}`
	req := h.call(t, context.Background(), http.MethodPost, "/workspaces/ws/mcp/approved-commands", json.RawMessage(bad), true)
	if req.Code != 400 {
		t.Fatalf("caller pass accepted: %d", req.Code)
	}
}
func TestApprovedCommandDuplicateStartSurvivesRequestDisconnect(t *testing.T) {
	h := newApprovedHarness(t)
	j := h.job()
	j.Command.Argv = []string{"sh", "-c", "sleep 0.1; printf x >> ignored-once"}
	ctx, cancel := context.WithCancel(context.Background())
	first := h.start(t, ctx, j)
	cancel()
	if first.Code != 202 {
		t.Fatalf("start %d", first.Code)
	}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if rec := h.start(t, context.Background(), j); rec.Code != 200 {
				t.Errorf("duplicate %d", rec.Code)
			}
		}()
	}
	wg.Wait()
	result := h.wait(t, j.RunID)
	if result.Status != "passed" {
		t.Fatalf("request killed job: %s", result.Reason)
	}
	if rec := h.start(t, context.Background(), j); rec.Code != 200 {
		t.Fatalf("terminal retry %d", rec.Code)
	}
	sideEffect, err := os.ReadFile(filepath.Join(h.dir, "ignored-once"))
	if err != nil || string(sideEffect) != "x" {
		t.Fatal("duplicate execution")
	}
	j.Command.Argv = []string{"false"}
	if rec := h.start(t, context.Background(), j); rec.Code != 409 {
		t.Fatalf("conflicting reuse %d", rec.Code)
	}
	for _, action := range []struct{ method, suffix string }{{http.MethodGet, ""}, {http.MethodPost, "/cancel"}} {
		rec := h.call(t, context.Background(), action.method, "/workspaces/ws/mcp/approved-commands/"+j.RunID+action.suffix+"?agentSessionId=other", nil, true)
		if rec.Code != 404 {
			t.Fatalf("scope leak %d", rec.Code)
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.authorizations) != 1 || len(h.finishes) != 1 {
		t.Fatal("duplicate callback or missing finish")
	}
}
func TestApprovedCommandCancelTimeoutAndCapacity(t *testing.T) {
	for _, mode := range []string{"cancel", "timeout", "owner teardown", "shutdown"} {
		t.Run(mode, func(t *testing.T) {
			checkApprovedTeardown(t, mode)
		})
	}
}

func checkApprovedTeardown(t *testing.T, mode string) {
	t.Helper()
	t.Setenv("APPROVED_COMMAND_MAX_ACTIVE", "1")
	t.Setenv("SECRET_EXEC_GRACE_MS", "50")
	h := newApprovedHarness(t)
	j := h.job()
	j.Command.Argv = []string{"sh", "-c", "touch ignored-started; (sleep 3; touch ignored-survived) & wait"}
	if mode == "timeout" {
		// The deadline includes Git inspection and authorization before the process starts.
		j.Command.TimeoutMs = 2000
	}
	if rec := h.start(t, context.Background(), j); rec.Code != 202 {
		t.Fatalf("start %d", rec.Code)
	}
	deadline := time.Now().Add(4 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(h.dir, "ignored-started")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("process never started")
		}
		time.Sleep(5 * time.Millisecond)
	}
	other := j
	other.RunID = "01MAJB0DME6PWWJ6HG3Z302HW3"
	rec := h.start(t, context.Background(), other)
	var denied approvedCommandResult
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &denied) != nil || denied.RunID != other.RunID || denied.Status != "failed" || denied.Reason != "denied" {
		t.Fatalf("unconfirmed capacity refusal %d %s", rec.Code, rec.Body.String())
	}
	h.stopAttempt(t, mode, j.RunID)
	result := h.wait(t, j.RunID)
	expected := "cancelled"
	if mode == "timeout" {
		expected = "timed_out"
	}
	if result.Status != expected {
		t.Fatalf("want %s got %s", expected, result.Status)
	}
	time.Sleep(3100 * time.Millisecond)
	if _, err := os.Stat(filepath.Join(h.dir, "ignored-survived")); !os.IsNotExist(err) {
		t.Fatal("child survived teardown")
	}
}

func (h *approvedHarness) stopAttempt(t *testing.T, mode, runID string) {
	t.Helper()
	switch mode {
	case "cancel":
		for i := 0; i < 2; i++ {
			rec := h.call(t, context.Background(), http.MethodPost, "/workspaces/ws/mcp/approved-commands/"+runID+"/cancel?agentSessionId=session", nil, true)
			if rec.Code != 200 {
				t.Fatalf("cancel %d", rec.Code)
			}
		}
	case "owner teardown":
		h.s.cancelSecretExecutionsForOwner("ws", "session")
	case "shutdown":
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		h.s.stopSecretExecutions(ctx)
	}

}
func TestApprovedCommandRetryRetainedResult(t *testing.T) {
	h := newApprovedHarness(t)
	j := h.job()
	if h.start(t, context.Background(), j).Code != 202 {
		t.Fatal("start failed")
	}
	h.wait(t, j.RunID)
	record, err := h.s.store.GetJob(j.RunID)
	if err != nil {
		t.Fatal(err)
	}
	snapshot, err := approvedSnapshot(record)
	if err != nil {
		t.Fatal(err)
	}
	// Model a failed terminal write. Storage still knows only the running job.
	record.Status = "running"
	record.CompletedAt = ""
	if err = h.s.store.UpsertJob(*record); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	close(done)
	h.s.approvedCommandsMu.Lock()
	h.s.approvedCommands[j.RunID] = &approvedCommandState{Snapshot: snapshot, Done: done, Cancel: func() {}}
	h.s.approvedCommandsMu.Unlock()
	h.call(t, context.Background(), http.MethodGet, "/workspaces/ws/mcp/approved-commands/"+j.RunID+"?agentSessionId=session", nil, true)
	stored, err := h.s.store.GetJob(j.RunID)
	if err != nil || stored.Status != "passed" {
		t.Fatal("status failed to persist retained terminal job")
	}
}
func TestApprovedCommandRecoveryDoesNotReplayAndRetriesAreBounded(t *testing.T) {
	t.Setenv("APPROVED_COMMAND_CALLBACK_RETRY_MS", "1")
	h := newApprovedHarness(t)
	j := h.job()
	// Simulate a crash after durable acceptance but before completion; startup
	// invalidates the process result and reports interrupted without running argv.
	snapshot := approvedCommandSnapshot{WorkspaceID: "ws", SessionID: "session", Generation: "generation-a", Fingerprint: approvedCommandFingerprint(j), Result: approvedCommandResult{RunID: j.RunID, Status: "running", Reason: "running"}}
	raw, _ := json.Marshal(snapshot)
	if err := h.s.store.UpsertJob(persistence.JobRecord{ID: j.RunID, Kind: approvedCommandKind, ScopeID: secretExecScope("ws", "session"), Status: "running", CurrentStep: snapshot.Fingerprint, ResultJSON: string(raw)}); err != nil {
		t.Fatal(err)
	}
	if err := h.s.store.MarkActiveJobsInterrupted(); err != nil {
		t.Fatal(err)
	}
	h.s.recoverApprovedCommands(context.Background())
	result := h.wait(t, j.RunID)
	if result.Status != "interrupted" || result.Reason != "interrupted" {
		t.Fatal("running snapshot resurrected")
	}
	if rec := h.start(t, context.Background(), j); rec.Code != 200 {
		t.Fatalf("recovered duplicate %d", rec.Code)
	}
	h.s.recoverApprovedCommands(context.Background())
	h.mu.Lock()
	if len(h.authorizations) != 0 || len(h.finishes) != 1 || h.finishes[0].Status != "interrupted" {
		t.Fatal("recovery replayed or failed to report")
	}
	h.mu.Unlock()

	j.RunID = "01MAJB0DME6PWWJ6HG3Z302HW3"
	h.mu.Lock()
	h.finishStatus = 503
	h.mu.Unlock()
	if rec := h.start(t, context.Background(), j); rec.Code != 202 {
		t.Fatalf("start %d", rec.Code)
	}
	if result := h.wait(t, j.RunID); result.Status != "passed" {
		t.Fatalf("job failed %s", result.Reason)
	}
	h.mu.Lock()
	if len(h.finishes) != 4 {
		t.Fatalf("finish attempts %d", len(h.finishes))
	}
	h.mu.Unlock()
	h.s.recoverApprovedCommands(context.Background())
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.finishes) != 4 {
		t.Fatal("restart exceeded durable retry budget")
	}
}

func TestApprovedCommandHiddenTrackedEditsFailClosed(t *testing.T) {
	for _, flag := range []string{"--assume-unchanged", "--skip-worktree"} {
		t.Run(flag, func(t *testing.T) {
			h := newApprovedHarness(t)
			j := h.job()
			h.git(t, "update-index", flag, "tracked")
			if err := os.WriteFile(filepath.Join(h.dir, "tracked"), []byte("hidden edit"), 0600); err != nil {
				t.Fatal(err)
			}
			if strings.TrimSpace(h.git(t, "status", "--porcelain")) != "" {
				t.Fatal("fixture did not hide tracked change")
			}
			if rec := h.start(t, context.Background(), j); rec.Code != 202 {
				t.Fatalf("start %d", rec.Code)
			}
			result := h.wait(t, j.RunID)
			if result.Status != "failed" || result.Reason != "git_unavailable" {
				t.Fatal("hidden tracked edits earned evidence")
			}
			h.mu.Lock()
			defer h.mu.Unlock()
			if len(h.authorizations) != 0 || len(h.finishes) != 1 {
				t.Fatal("unverifiable index authorized")
			}
		})
	}
}

func TestApprovedCommandWrongSessionCannotCancelActiveAttempt(t *testing.T) {
	h := newApprovedHarness(t)
	j := h.job()
	reached, release := make(chan struct{}), make(chan struct{})
	h.authorize = func(w http.ResponseWriter, r *http.Request) {
		close(reached)
		<-release
		writeJSON(w, 200, approvedCommandLaunch{Allowed: true})
	}
	if rec := h.start(t, context.Background(), j); rec.Code != 202 {
		t.Fatalf("start %d", rec.Code)
	}
	select {
	case <-reached:
	case <-time.After(4 * time.Second):
		close(release)
		t.Fatal("authorization not reached")
	}
	rec := h.call(t, context.Background(), http.MethodPost, "/workspaces/ws/mcp/approved-commands/"+j.RunID+"/cancel?agentSessionId=other", nil, true)
	close(release)
	if rec.Code != 404 {
		t.Fatalf("wrong-session cancel %d", rec.Code)
	}
	if result := h.wait(t, j.RunID); result.Status != "passed" {
		t.Fatalf("foreign session cancelled attempt: %s", result.Reason)
	}
}
func TestApprovedCommandRecoveryPagesPastBatchSize(t *testing.T) {
	h := newApprovedHarness(t)
	for i := 0; i < 105; i++ {
		id := fmt.Sprintf("01MAJB0DME6PWWJ6HG3Z3%05d", i)
		snapshot := approvedCommandSnapshot{WorkspaceID: "ws", SessionID: "session", Generation: "generation-a", Fingerprint: "safe-fingerprint", FinishReported: i != 104, Result: approvedCommandResult{RunID: id, Status: "passed", Reason: "completed", CommitSHA: &h.sha}}
		raw, _ := json.Marshal(snapshot)
		if err := h.s.store.UpsertJob(persistence.JobRecord{ID: id, Kind: approvedCommandKind, ScopeID: secretExecScope("ws", "session"), Status: "passed", CompletedAt: "complete", ResultJSON: string(raw)}); err != nil {
			t.Fatal(err)
		}
	}
	h.s.recoverApprovedCommands(context.Background())
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.finishes) != 1 || h.finishes[0].RunID != "01MAJB0DME6PWWJ6HG3Z300104" {
		t.Fatal("recovery stopped at first page")
	}
}

func TestApprovedCommandTerminalFinishDoesNotRetry(t *testing.T) {
	h := newApprovedHarness(t)
	j := h.job()
	h.finishStatus = 410
	if rec := h.start(t, context.Background(), j); rec.Code != 202 {
		t.Fatalf("start %d", rec.Code)
	}
	if result := h.wait(t, j.RunID); result.Status != "passed" {
		t.Fatalf("execution result %s", result.Reason)
	}
	h.s.recoverApprovedCommands(context.Background())
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.finishes) != 1 {
		t.Fatal("terminal workspace callback retried")
	}
	if h.s.callbacksTerminal.Load() {
		t.Fatal("one workspace terminal stopped node reporters")
	}
}

func TestApprovedCommandCannotChangeTheApprovedDirectory(t *testing.T) {
	h := newApprovedHarness(t)
	j := h.job()
	nested := filepath.Join(h.dir, "ignored-subdir")
	if err := os.Mkdir(nested, 0700); err != nil {
		t.Fatal(err)
	}
	h.s.secretExecContextResolver = func(context.Context, string, string) (string, string, string, error) { return "", "", nested, nil }
	if rec := h.start(t, context.Background(), j); rec.Code != 202 {
		t.Fatalf("start %d", rec.Code)
	}
	result := h.wait(t, j.RunID)
	if result.Reason != "git_unavailable" {
		t.Fatal("command escaped its approved project root")
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.authorizations) != 0 || len(h.finishes) != 1 {
		t.Fatal("unexpected authorization for subdirectory")
	}
}
