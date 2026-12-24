package server

import (
	"bytes"
	"context"
	"crypto/rsa"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/persistence"
)

type secretExecHarness struct {
	t   *testing.T
	s   *Server
	key *rsa.PrivateKey
	dir string
}

func newSecretExecHarness(t *testing.T) *secretExecHarness {
	t.Helper()
	s, key := secretExecTestServer(t)
	store, err := persistence.Open(filepath.Join(t.TempDir(), "jobs.db"))
	if err != nil {
		t.Fatal(err)
	}
	s.store = store
	dir := t.TempDir()
	s.secretExecContextResolver = func(context.Context, string, string) (string, string, string, error) { return "", "", dir, nil }
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		s.stopSecretExecutions(ctx)
		_ = store.Close()
	})
	return &secretExecHarness{t, s, key, dir}
}

func secretExecTestJob(n int) string { return fmt.Sprintf("sx-%064x", n) }

func (h *secretExecHarness) send(ctx context.Context, method, path, workspace string, body any) *httptest.ResponseRecorder {
	h.t.Helper()
	raw, _ := json.Marshal(body)
	req := httptest.NewRequest(method, path, bytes.NewReader(raw)).WithContext(ctx)
	req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(h.t, h.key, h.s.config.NodeID, workspace))
	req.Header.Set("X-SAM-Node-Id", h.s.config.NodeID)
	req.Header.Set("X-SAM-Workspace-Id", workspace)
	rec := httptest.NewRecorder()
	mux := http.NewServeMux()
	mux.HandleFunc("POST /workspaces/{workspaceId}/mcp/secret-exec", h.s.handleMcpSecretExecStart)
	mux.HandleFunc("GET /workspaces/{workspaceId}/mcp/secret-exec/{jobId}", h.s.handleMcpSecretExecStatus)
	mux.HandleFunc("POST /workspaces/{workspaceId}/mcp/secret-exec/{jobId}/cancel", h.s.handleMcpSecretExecCancel)
	mux.ServeHTTP(rec, req)
	return rec
}

func (h *secretExecHarness) start(workspace string, n int, query, script string) (*httptest.ResponseRecorder, secretExecSnapshot) {
	h.t.Helper()
	rec := h.send(context.Background(), http.MethodPost, "/workspaces/"+workspace+"/mcp/secret-exec"+query, workspace, secretExecRequest{
		JobID: secretExecTestJob(n), SessionID: "session", Fingerprint: strings.Repeat("e", 64), Argv: []string{"sh", "-c", script}, TimeoutMs: 60000,
	})
	return rec, h.snapshot(rec)
}

func (h *secretExecHarness) status(workspace string, n int, extra string) (*httptest.ResponseRecorder, secretExecSnapshot) {
	h.t.Helper()
	rec := h.send(context.Background(), http.MethodGet, "/workspaces/"+workspace+"/mcp/secret-exec/"+secretExecTestJob(n)+"?agentSessionId=session"+extra, workspace, nil)
	return rec, h.snapshot(rec)
}

func (h *secretExecHarness) snapshot(rec *httptest.ResponseRecorder) secretExecSnapshot {
	h.t.Helper()
	var snapshot secretExecSnapshot
	if err := json.Unmarshal(rec.Body.Bytes(), &snapshot); err != nil {
		h.t.Fatalf("status %d: %v", rec.Code, err)
	}
	return snapshot
}

func secretExecErrorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct{ Code string }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body.Code
}

func TestSecretExecStartWaitReturnsTheFinishedResult(t *testing.T) {
	h := newSecretExecHarness(t)
	rec, snapshot := h.start("ws", 1, "?waitMs=8000", "sleep 0.2; printf done")
	if rec.Code != http.StatusOK || snapshot.Status != "completed" || snapshot.Stdout != "done" {
		t.Fatalf("code=%d status=%s", rec.Code, snapshot.Status)
	}
	// Control: without the option the same kind of job answers at once.
	rec, snapshot = h.start("ws", 2, "", "sleep 0.2; printf done")
	if rec.Code != http.StatusAccepted || snapshot.Status != "running" {
		t.Fatalf("code=%d status=%s", rec.Code, snapshot.Status)
	}
}

func TestSecretExecWaitIsBoundedAndTheJobSurvivesIt(t *testing.T) {
	t.Setenv("SECRET_EXEC_MAX_WAIT_MS", "100")
	h := newSecretExecHarness(t)
	began := time.Now()
	rec, snapshot := h.start("ws", 1, "?waitMs=60000", "while ! test -f go; do sleep 0.05; done; printf late")
	if rec.Code != http.StatusAccepted || snapshot.Status != "running" || time.Since(began) > 10*time.Second {
		t.Fatalf("code=%d status=%s after %s", rec.Code, snapshot.Status, time.Since(began))
	}
	if _, snapshot = h.status("ws", 1, "&waitMs=50"); snapshot.Status != "running" {
		t.Fatalf("status %s", snapshot.Status)
	}
	// Status waits too, and a waiting call must not hold the lock the job needs to finish.
	t.Setenv("SECRET_EXEC_MAX_WAIT_MS", "20000")
	h.start("ws", 2, "?waitMs=20000", "touch go")
	if _, snapshot = h.status("ws", 1, "&waitMs=20000"); snapshot.Status != "completed" || snapshot.Stdout != "late" {
		t.Fatalf("status %s", snapshot.Status)
	}
}

func TestSecretExecWaitEndsWithTheRequestAndOnlyServesTheOwner(t *testing.T) {
	h := newSecretExecHarness(t)
	h.start("ws", 1, "", "sleep 30")
	path := "/mcp/secret-exec/" + secretExecTestJob(1) + "?waitMs=8000&agentSessionId="
	began := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	h.send(ctx, http.MethodGet, "/workspaces/ws"+path+"session", "ws", nil)
	for _, foreign := range []struct{ workspace, session string }{{"ws", "other"}, {"other-ws", "session"}} {
		rec := h.send(context.Background(), http.MethodGet, "/workspaces/"+foreign.workspace+path+foreign.session, foreign.workspace, nil)
		if rec.Code != http.StatusNotFound || secretExecErrorCode(t, rec) != secretExecCodeNotFound {
			t.Fatalf("code %d", rec.Code)
		}
	}
	if elapsed := time.Since(began); elapsed > 5*time.Second {
		t.Fatalf("waited %s for requests that had nothing to wait for", elapsed)
	}
}

func TestSecretExecRepeatedStartWaitsForTheRunningJob(t *testing.T) {
	h := newSecretExecHarness(t)
	script := "printf x >> effect; while ! test -f go; do sleep 0.05; done; cat effect"
	h.start("ws", 1, "", script)
	h.start("ws", 2, "", "sleep 0.3; touch go")
	rec, snapshot := h.start("ws", 1, "?waitMs=8000", script)
	if rec.Code != http.StatusOK || snapshot.Status != "completed" || snapshot.Stdout != "x" {
		t.Fatalf("code=%d status=%s ran=%d", rec.Code, snapshot.Status, len(snapshot.Stdout))
	}
}

func TestSecretExecWorkspaceBudgetLeavesRoomForOthers(t *testing.T) {
	h := newSecretExecHarness(t)
	next := 0
	fill := func(workspace string) *httptest.ResponseRecorder {
		next++
		rec, _ := h.start(workspace, next, "", "sleep 30")
		return rec
	}
	for range defaultSecretExecMaxActivePerWorkspace {
		if rec := fill("ws"); rec.Code != http.StatusAccepted {
			t.Fatalf("code %d", rec.Code)
		}
	}
	if rec := fill("ws"); rec.Code != http.StatusTooManyRequests || secretExecErrorCode(t, rec) != secretExecCodeWorkspaceBusy {
		t.Fatalf("a workspace over its budget: code %d", rec.Code)
	}
	for range defaultSecretExecMaxActive - defaultSecretExecMaxActivePerWorkspace {
		if rec := fill("other-ws"); rec.Code != http.StatusAccepted {
			t.Fatalf("the other workspace got no room: code %d", rec.Code)
		}
	}
	if rec := fill("other-ws"); rec.Code != http.StatusTooManyRequests || secretExecErrorCode(t, rec) != secretExecCodeNodeBusy {
		t.Fatalf("node ceiling: code %d", rec.Code)
	}
	// Ending one job frees its place.
	h.send(context.Background(), http.MethodPost, "/workspaces/ws/mcp/secret-exec/"+secretExecTestJob(1)+"/cancel?agentSessionId=session", "ws", nil)
	if _, snapshot := h.status("ws", 1, "&waitMs=8000"); snapshot.Status != "cancelled" {
		t.Fatalf("status %s", snapshot.Status)
	}
	if rec := fill("ws"); rec.Code != http.StatusAccepted {
		t.Fatalf("freed place not reusable: code %d", rec.Code)
	}
}

func TestSecretExecStoresReadableOutputAndReportsPatternRedaction(t *testing.T) {
	h := newSecretExecHarness(t)
	generated := "abcDEF1234567890abcDEF1234567890"
	h.start("ws", 1, "?waitMs=8000", `printf '%s\n' 'API_TOKEN="x"' 'token: ${{ secrets.X }}'`)
	// Read twice: the first answer can come from memory, this one from the store.
	_, snapshot := h.status("ws", 1, "")
	if snapshot.Stdout != "API_TOKEN=\"x\"\ntoken: ${{ secrets.X }}\n" || snapshot.PatternRedacted || snapshot.Redacted {
		t.Fatalf("ordinary output changed: %q pattern=%v exact=%v", snapshot.Stdout, snapshot.PatternRedacted, snapshot.Redacted)
	}
	_, first := h.start("ws", 2, "?waitMs=8000", `printf 'Authorization: Bearer `+generated+`' >&2`)
	rec, stored := h.status("ws", 2, "")
	for _, got := range []secretExecSnapshot{first, stored} {
		if got.Stderr != "Authorization: Bearer [REDACTED]" || !got.PatternRedacted || got.Redacted {
			t.Fatalf("pattern=%v exact=%v", got.PatternRedacted, got.Redacted)
		}
	}
	if strings.Contains(rec.Body.String(), generated) {
		t.Fatal("credential-like text stored")
	}
}

func TestSecretExecErrorsNameTheirCause(t *testing.T) {
	h := newSecretExecHarness(t)
	h.start("ws", 1, "?waitMs=8000", "true")
	post := func(change func(*secretExecRequest)) *httptest.ResponseRecorder {
		req := secretExecRequest{JobID: secretExecTestJob(9), SessionID: "session", Fingerprint: strings.Repeat("e", 64), Argv: []string{"true"}}
		change(&req)
		return h.send(context.Background(), http.MethodPost, "/workspaces/ws/mcp/secret-exec", "ws", req)
	}
	for want, change := range map[string]func(*secretExecRequest){
		secretExecCodeInvalidRequest:    func(r *secretExecRequest) { r.Argv = nil },
		secretExecCodeSecretUnavailable: func(r *secretExecRequest) { r.SecretNames = []string{"MISSING"} },
		secretExecCodeKeyConflict: func(r *secretExecRequest) {
			r.JobID, r.Fingerprint = secretExecTestJob(1), strings.Repeat("f", 64)
		},
	} {
		if got := secretExecErrorCode(t, post(change)); got != want {
			t.Errorf("code %q, want %q", got, want)
		}
	}
	h.s.secretExecContextResolver = nil
	if got := secretExecErrorCode(t, post(func(*secretExecRequest) {})); got != secretExecCodeSessionInactive {
		t.Errorf("code %q, want %q", got, secretExecCodeSessionInactive)
	}
}

// A name the container does not hold at all, such as a token minted for this
// job, says nothing about whether its environment predates managed secrets.
func TestSecretExecEnvironmentModeReadsTheContainer(t *testing.T) {
	h := newSecretExecHarness(t)
	placeholder := "__SAM_SECRET_REQUIRES_EXEC_WITH_SECRETS__STORED__"
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	for n, tc := range []struct{ held, want string }{
		{"", "placeholder"},
		{"export STORED='" + placeholder + "'", "placeholder"},
		{"export STORED='synthetic-old-value'", "legacy"},
	} {
		script := "#!/bin/sh\n[ \"$4\" = /etc/sam/project-env ] && cat <<'EOF'\n" + tc.held + "\nEOF\nexit 0\n"
		if err := os.WriteFile(filepath.Join(bin, "docker"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		h.s.secretExecContextResolver = func(context.Context, string, string) (string, string, string, error) {
			return "container", "", h.dir, nil
		}
		rec := h.send(context.Background(), http.MethodPost, "/workspaces/ws/mcp/secret-exec", "ws", secretExecRequest{
			JobID: secretExecTestJob(n), SessionID: "session", Fingerprint: strings.Repeat("e", 64), Argv: []string{"true"},
			SecretNames: []string{"MINTED"},
			ManagedEnv:  []secretExecEnv{{Key: "MINTED", Value: "synthetic-minted", IsSecret: true}, {Key: "STORED", Value: placeholder, IsSecret: true}},
		})
		if got := h.snapshot(rec).Execution.EnvironmentMode; got != tc.want {
			t.Errorf("container holds %q: mode %q, want %q", tc.held, got, tc.want)
		}
	}
}
