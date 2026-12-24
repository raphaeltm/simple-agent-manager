package server

import (
	"bytes"
	"context"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/persistence"
)

type approvedHarness struct {
	s               *Server
	key             *rsa.PrivateKey
	mux             *http.ServeMux
	dir, sha, token string
	mu              sync.Mutex
	authorizations  []approvedCommandAuthorization
	finishes        []approvedCommandResult
	authorize       func(http.ResponseWriter, *http.Request)
	finishStatus    int
}

func newApprovedHarness(t *testing.T) *approvedHarness {
	t.Helper()
	s, key := secretExecTestServer(t)
	store, err := persistence.Open(filepath.Join(t.TempDir(), "jobs.db"))
	if err != nil {
		t.Fatal(err)
	}
	s.store = store
	s.done = make(chan struct{})
	h := &approvedHarness{s: s, key: key, dir: t.TempDir(), finishStatus: 200}
	h.git(t, "init", "-q")
	h.git(t, "config", "user.name", "Synthetic Test")
	h.git(t, "config", "user.email", "synthetic@example.invalid")
	if err := os.WriteFile(filepath.Join(h.dir, "tracked"), []byte("initial"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.dir, ".gitignore"), []byte("ignored*\n"), 0600); err != nil {
		t.Fatal(err)
	}
	h.git(t, "add", ".")
	h.git(t, "commit", "-qm", "initial")
	h.sha = strings.TrimSpace(h.git(t, "rev-parse", "HEAD"))
	h.token = signGitCredentialGenerationToken(t, key, "ws", "generation-a")
	s.workspaces["ws"] = &WorkspaceRuntime{ID: "ws", ProjectID: "project", Status: "running", CallbackToken: h.token}
	s.sessionTaskCtx = map[string]taskCallbackContext{"ws:session": {TaskID: "task", ProjectID: "project", WorkspaceID: "ws"}}
	s.secretExecContextResolver = func(ctx context.Context, workspace, session string) (string, string, string, error) {
		if ctx.Err() != nil {
			return "", "", "", ctx.Err()
		}
		if workspace != "ws" || session != "session" {
			return "", "", "", fmt.Errorf("Agent session is not active")
		}
		return "", "", h.dir, nil
	}
	callback := httptest.NewServer(http.HandlerFunc(h.callback))

	s.config.ControlPlaneURL = callback.URL
	h.mux = http.NewServeMux()
	s.setupRoutes(h.mux)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		s.stopApprovedCommands(ctx)
		callback.Close()
		store.Close()
	})
	return h
}
func (h *approvedHarness) callback(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer "+h.token {
		http.Error(w, "wrong token", 401)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/authorize") {
		var input approvedCommandAuthorization
		if json.NewDecoder(r.Body).Decode(&input) != nil {
			http.Error(w, "invalid authorization", 400)
			return
		}
		h.mu.Lock()
		h.authorizations = append(h.authorizations, input)
		fn := h.authorize
		h.mu.Unlock()
		if fn != nil {
			fn(w, r)
			return
		}
		writeJSON(w, 200, approvedCommandLaunch{Allowed: true})
		return
	}
	if !strings.HasPrefix(r.URL.Path, "/api/workspaces/ws/approved-commands/") || !strings.HasSuffix(r.URL.Path, "/finish") {
		http.Error(w, "bad path", 404)
		return
	}
	var result approvedCommandResult
	if json.NewDecoder(r.Body).Decode(&result) != nil {
		http.Error(w, "bad result", 400)
		return
	}
	h.mu.Lock()
	h.finishes = append(h.finishes, result)
	status := h.finishStatus
	h.mu.Unlock()
	writeJSON(w, status, map[string]bool{"ok": status == 200})
}

func (h *approvedHarness) git(t *testing.T, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = h.dir
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + h.dir, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null"}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("fixture git failed: %v", err)
	}
	return string(out)
}
func (h *approvedHarness) job() approvedCommandJob {
	return approvedCommandJob{RunID: "01MAJB0DME6PWWJ6HG3Z302HW2", TaskID: "task", SessionID: "session", ProjectID: "project", UserID: "user-1", RevisionID: "revision", ExpectedSHA: &h.sha, Command: approvedCommandDefinition{Name: "test", Argv: []string{"printf", "ordinary success"}, Requires: []string{}, TimeoutMs: 5000}}
}
func (h *approvedHarness) call(t *testing.T, ctx context.Context, method, path string, body any, auth bool) *httptest.ResponseRecorder {
	t.Helper()
	raw, _ := json.Marshal(body)
	req := httptest.NewRequest(method, path, bytes.NewReader(raw)).WithContext(ctx)
	if auth {
		req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, h.key, h.s.config.NodeID, "ws"))
	}
	req.Header.Set("X-SAM-Node-Id", h.s.config.NodeID)
	req.Header.Set("X-SAM-Workspace-Id", "ws")
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec
}
func (h *approvedHarness) start(t *testing.T, ctx context.Context, job approvedCommandJob) *httptest.ResponseRecorder {
	return h.call(t, ctx, http.MethodPost, "/workspaces/ws/mcp/approved-commands", job, true)
}
func (h *approvedHarness) wait(t *testing.T, id string) approvedCommandResult {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		rec := h.call(t, context.Background(), http.MethodGet, "/workspaces/ws/mcp/approved-commands/"+id+"?agentSessionId=session", nil, true)
		if rec.Code != 200 {
			t.Fatalf("status %d", rec.Code)
		}
		var result approvedCommandResult
		if json.Unmarshal(rec.Body.Bytes(), &result) != nil {
			t.Fatal("bad status contract")
		}
		h.s.approvedCommandsMu.Lock()
		active := h.s.approvedCommands[id] != nil
		h.s.approvedCommandsMu.Unlock()
		if result.Status != "running" && !active {
			return result
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("job did not finish")
	return approvedCommandResult{}
}
func TestApprovedCommandSmallLogLimit(t *testing.T) {
	t.Setenv("APPROVED_COMMAND_OUTPUT_BYTES", "64")
	h := newApprovedHarness(t)
	job := h.job()
	if h.start(t, context.Background(), job).Code != 202 || h.wait(t, job.RunID).Status != "passed" {
		t.Fatal("log limit truncated Git evidence")
	}
}
func TestApprovedCommandQuotedOutputRecovery(t *testing.T) {
	h := newApprovedHarness(t)
	job := h.job()
	job.Command.Argv = []string{"printf", "jwt=synthetic\""}
	if h.start(t, context.Background(), job).Code != 202 {
		t.Fatal("start failed")
	}
	result := h.wait(t, job.RunID)
	if result.Status != "passed" || strings.Contains(result.Output, "synthetic") {
		t.Fatal("failed to restore a redacted result")
	}
}
func TestApprovedCommandGitEvidenceThroughCallbacks(t *testing.T) {
	for _, tc := range []struct {
		name, reason string
		prepare      func(*testing.T, *approvedHarness, *approvedCommandJob)
	}{
		{"clean", "completed", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) { j.ExpectedSHA = nil }},
		{"unstaged", "dirty", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) {
			os.WriteFile(filepath.Join(h.dir, "tracked"), []byte("edit"), 0600)
		}},
		{"staged", "dirty", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) {
			os.WriteFile(filepath.Join(h.dir, "tracked"), []byte("edit"), 0600)
			h.git(t, "add", "tracked")
		}},
		{"untracked", "dirty", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) {
			os.WriteFile(filepath.Join(h.dir, "untracked"), []byte("edit"), 0600)
		}},
		{"ignored", "completed", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) {
			os.WriteFile(filepath.Join(h.dir, "ignored-output"), []byte("output"), 0600)
		}},
		{"changed commit", "changed", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) {
			h.git(t, "commit", "--allow-empty", "-qm", "new")
		}},
		{"git unavailable", "git_unavailable", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) {
			os.RemoveAll(filepath.Join(h.dir, ".git"))
		}},
		{"setup dirties", "dirty", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) {
			j.Command.SetupArgv = []string{"sh", "-c", "echo edit > tracked"}
		}},
		{"setup changes commit", "changed", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) {
			j.Command.SetupArgv = []string{"git", "-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid", "commit", "--allow-empty", "-qm", "setup"}
		}},
		{"setup fails", "setup_failed", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) { j.Command.SetupArgv = []string{"false"} }},
		{"command dirties", "dirty", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) {
			j.Command.Argv = []string{"sh", "-c", "echo edit > tracked"}
		}},
		{"command changes commit", "changed", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) {
			j.Command.Argv = []string{"git", "-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid", "commit", "--allow-empty", "-qm", "command"}
		}},
		{"command fails", "command_failed", func(t *testing.T, h *approvedHarness, j *approvedCommandJob) { j.Command.Argv = []string{"false"} }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newApprovedHarness(t)
			j := h.job()
			tc.prepare(t, h, &j)
			rec := h.start(t, context.Background(), j)
			if rec.Code != 202 {
				t.Fatalf("start %d: %s", rec.Code, rec.Body.String())
			}
			result := h.wait(t, j.RunID)
			if result.Reason != tc.reason {
				t.Fatalf("want %s got %s", tc.reason, result.Reason)
			}
			if (result.Status == "passed") != (tc.reason == "completed") {
				t.Fatalf("bad status %s", result.Status)
			}
			h.assertCompletion(t, j, result)
		})
	}
}

func (h *approvedHarness) assertCompletion(t *testing.T, j approvedCommandJob, result approvedCommandResult) {
	t.Helper()
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.finishes) != 1 || h.finishes[0].Reason != result.Reason {
		t.Fatal("missing authoritative finish")
	}
	if result.Reason == "completed" && (len(h.authorizations) != 1 || h.authorizations[0].CommitSHA != h.sha || h.authorizations[0].RevisionID != j.RevisionID || h.authorizations[0].SessionID != j.SessionID || result.CommitSHA == nil || *result.CommitSHA != h.sha) {
		t.Fatal("incomplete verified authorization")
	}
}
func TestApprovedCommandSecretSetupAndNoCapture(t *testing.T) {
	h := newApprovedHarness(t)
	j := h.job()
	j.Command.SecretName = "reader"
	j.Command.Requires = []string{"test-first"}
	// A stale inherited value must not reach setup, Git or ordinary commands.
	h.s.secretExecBaseEnv = append(h.s.secretExecBaseEnv, "SAM_COMMAND_SECRET=stale-synthetic")
	j.Command.SetupArgv = []string{"sh", "-c", "test -z \"${SAM_COMMAND_SECRET+x}\" && touch ignored-setup"}
	digest := fmt.Sprintf("%x  -", sha256.Sum256([]byte("synthetic-assigned-key")))
	j.Command.Argv = []string{"sh", "-c", fmt.Sprintf(`test -f ignored-setup && test "$(printf '%%s' "$SAM_COMMAND_SECRET" | sha256sum)" = %q; code=$?; printf '%%s' "$SAM_COMMAND_SECRET"; printf raw-keyed-stdout; printf '%%s' "$SAM_COMMAND_SECRET" >&2; printf raw-keyed-stderr >&2; exit $code`, digest)}
	h.authorize = func(w http.ResponseWriter, r *http.Request) {
		value := "synthetic-assigned-key"
		writeJSON(w, 200, approvedCommandLaunch{Allowed: true, Secret: &value})
	}
	if rec := h.start(t, context.Background(), j); rec.Code != 202 {
		t.Fatalf("start %d", rec.Code)
	}
	result := h.wait(t, j.RunID)
	if result.Status != "passed" || result.Output != "" {
		t.Fatalf("keyed result %s outputBytes=%d", result.Status, len(result.Output))
	}
	record, err := h.s.store.GetJob(j.RunID)
	if err != nil {
		t.Fatal(err)
	}
	for _, canary := range []string{"synthetic-assigned-key", "raw-keyed-stdout", "raw-keyed-stderr", h.token} {
		if strings.Contains(record.ResultJSON, canary) {
			t.Fatal("private data in record")
		}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.finishes) != 1 || h.finishes[0].Output != "" {
		t.Fatal("keyed output reached callback")
	}
}
func TestApprovedCommandDeniedOrMismatchedSecretNeverExecutes(t *testing.T) {
	for _, kind := range []string{"denied", "missing key", "unexpected key", "edited during authorize", "rotated during authorize", "task changed during authorize", "cancel during authorize"} {
		t.Run(kind, func(t *testing.T) {
			h := newApprovedHarness(t)
			j := h.job()
			j.Command.Argv = []string{"touch", "ignored-executed"}
			if kind == "missing key" {
				j.Command.SecretName = "key"
				j.Command.Requires = []string{"test-first"}
			}
			h.authorize = func(w http.ResponseWriter, r *http.Request) {
				h.respondToAuthorization(t, kind, w)

			}
			if rec := h.start(t, context.Background(), j); rec.Code != 202 {
				t.Fatalf("start %d", rec.Code)
			}
			result := h.wait(t, j.RunID)
			if result.Status == "passed" {
				t.Fatal("bad authorization passed")
			}
			if _, err := os.Stat(filepath.Join(h.dir, "ignored-executed")); !os.IsNotExist(err) {
				t.Fatal("command executed without valid authorization")
			}
		})
	}
}

func (h *approvedHarness) respondToAuthorization(t *testing.T, kind string, w http.ResponseWriter) {
	t.Helper()
	switch kind {
	case "denied":
		http.Error(w, "denied", 403)
		return
	case "unexpected key":
		v := "synthetic-extra"
		writeJSON(w, 200, approvedCommandLaunch{Allowed: true, Secret: &v})
		return
	case "edited during authorize":
		os.WriteFile(filepath.Join(h.dir, "tracked"), []byte("edit"), 0600)
	case "rotated during authorize":
		h.s.workspaceMu.Lock()
		h.s.workspaces["ws"].CallbackToken = generationTestToken(t, "ws", "workspace", "generation-b", time.Hour)
		h.s.workspaceMu.Unlock()
	case "task changed during authorize":
		h.s.sessionHostMu.Lock()
		h.s.sessionTaskCtx["ws:session"] = taskCallbackContext{TaskID: "other", ProjectID: "project", WorkspaceID: "ws"}
		h.s.sessionHostMu.Unlock()
	case "cancel during authorize":
		h.s.cancelApprovedCommandsForOwner("ws", "session")
	}
	writeJSON(w, 200, approvedCommandLaunch{Allowed: true})
}
