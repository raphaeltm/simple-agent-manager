package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
)

// heldGitHubCLIInstall replaces the install with one that waits at a barrier, so tests can
// observe the workspace while gh is still installing.
type heldGitHubCLIInstall struct {
	started chan struct{}
	release chan struct{}
	mu      sync.Mutex
	calls   int
	cfgs    []config.Config
	ctxErrs []error // ctx.Err() seen when the barrier released, one per call
	running int
	overlap bool
	outcome bootstrap.GitHubCLIOutcome
	err     error
	// keepsRunning models a package manager inside the container that does not stop when
	// the docker exec client is cancelled: the call returns only at the barrier.
	keepsRunning bool
}

func holdGitHubCLIInstall(t *testing.T) *heldGitHubCLIInstall {
	t.Helper()
	h := &heldGitHubCLIInstall{
		started: make(chan struct{}, 8),
		release: make(chan struct{}),
		outcome: bootstrap.GitHubCLIInstalled,
	}
	original := ensureGitHubCLIInContainer
	ensureGitHubCLIInContainer = func(ctx context.Context, cfg *config.Config) (bootstrap.GitHubCLIOutcome, error) {
		h.mu.Lock()
		h.calls++
		h.cfgs = append(h.cfgs, *cfg)
		h.running++
		if h.running > 1 {
			h.overlap = true
		}
		h.mu.Unlock()
		h.started <- struct{}{}
		h.mu.Lock()
		keepsRunning := h.keepsRunning
		h.mu.Unlock()
		if keepsRunning {
			<-h.release
		} else {
			select {
			case <-h.release:
			case <-ctx.Done():
			}
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		h.running--
		h.ctxErrs = append(h.ctxErrs, ctx.Err())
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return h.outcome, h.err
	}
	t.Cleanup(func() { ensureGitHubCLIInContainer = original })
	return h
}

func (h *heldGitHubCLIInstall) waitStarted(t *testing.T) {
	t.Helper()
	select {
	case <-h.started:
	case <-time.After(3 * time.Second):
		t.Fatal("the GitHub CLI install never started")
	}
}

func (h *heldGitHubCLIInstall) snapshot() (calls int, ctxErrs []error, overlap bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.calls, append([]error(nil), h.ctxErrs...), h.overlap
}

// gitHubCLIControlPlane serves the provisioning callbacks and records lifecycle timings.
type gitHubCLIControlPlane struct {
	*httptest.Server
	timings chan map[string]interface{}
}

func newGitHubCLIControlPlane(t *testing.T) *gitHubCLIControlPlane {
	t.Helper()
	cp := &gitHubCLIControlPlane{timings: make(chan map[string]interface{}, 8)}
	cp.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case hasSuffix(r.URL.Path, "/git-token"):
			_, _ = w.Write([]byte(`{"token":"ghs_test","expiresAt":"2099-12-31T00:00:00Z"}`))
		case hasSuffix(r.URL.Path, "/runtime-assets"):
			_, _ = w.Write([]byte(`{"envVars":[],"files":[]}`))
		case hasSuffix(r.URL.Path, "/lifecycle-timings"):
			raw, _ := io.ReadAll(r.Body)
			var payload map[string]interface{}
			_ = json.Unmarshal(raw, &payload)
			// The literal, not the Go constant: the API accepts only "github_cli".
			if payload["operation"] == "github_cli" {
				payload["_method"] = r.Method
				payload["_path"] = r.URL.Path
				payload["_authorization"] = r.Header.Get("Authorization")
				cp.timings <- payload
			}
			_, _ = w.Write([]byte(`{"accepted":true}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	t.Cleanup(cp.Close)
	return cp
}

func hasSuffix(path, suffix string) bool {
	return len(path) >= len(suffix) && path[len(path)-len(suffix):] == suffix
}

func (cp *gitHubCLIControlPlane) waitTiming(t *testing.T) map[string]interface{} {
	t.Helper()
	select {
	case payload := <-cp.timings:
		return payload
	case <-time.After(3 * time.Second):
		t.Fatal("no github_cli lifecycle timing was reported")
		return nil
	}
}

func (cp *gitHubCLIControlPlane) assertNoTiming(t *testing.T) {
	t.Helper()
	select {
	case payload := <-cp.timings:
		t.Fatalf("unexpected github_cli lifecycle timing: %v", payload)
	case <-time.After(200 * time.Millisecond):
	}
}

func stubPrepareWorkspace(t *testing.T) {
	t.Helper()
	original := prepareWorkspaceForRuntime
	prepareWorkspaceForRuntime = func(_ context.Context, cfg *config.Config, _ bootstrap.ProvisionState, _ *bootlog.Reporter) (bool, error) {
		cfg.ContainerUser = "vscode"
		return false, nil
	}
	t.Cleanup(func() { prepareWorkspaceForRuntime = original })
}

func waitForWorkspaceStatus(t *testing.T, s *Server, workspaceID, status string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if runtime, ok := s.getWorkspaceRuntime(workspaceID); ok {
			if snap := s.snapshotWorkspaceRuntime(runtime); snap.Status == status && !snap.ProvisioningActive {
				return
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	runtime, _ := s.getWorkspaceRuntime(workspaceID)
	t.Fatalf("workspace never reached %q: %#v", status, s.snapshotWorkspaceRuntime(runtime))
}

func hasNodeEvent(s *Server, workspaceID, eventType string) bool {
	s.eventMu.RLock()
	defer s.eventMu.RUnlock()
	for _, event := range s.workspaceEvents[workspaceID] {
		if event.Type == eventType {
			return true
		}
	}
	return false
}

// A restart through the real handler reports the workspace ready while gh is still
// installing; the install then finishes and its outcome is stored.
func TestWorkspaceIsReadyWhileGitHubCLIInstalls(t *testing.T) {
	held := holdGitHubCLIInstall(t)
	stubPrepareWorkspace(t)
	cp := newGitHubCLIControlPlane(t)
	s, token, finish := newRestartGenerationTestServer(t, "evicted")
	s.config.ControlPlaneURL = cp.URL
	s.config.CallbackToken = "callback-token"
	finish(nil)

	body := `{"evictionGeneration":"` + restartTestGeneration + `","expectedEvictionGeneration":""}`
	if rec := postWorkspaceReprovision(t, s, token, "restart", body); rec.Code != http.StatusAccepted {
		t.Fatalf("restart: %d %s", rec.Code, rec.Body.String())
	}
	held.waitStarted(t)
	// Setup finished and the workspace is running while the install is held at the barrier.
	waitForWorkspaceStatus(t, s, "ws-restart", "running")
	if calls, ctxErrs, _ := held.snapshot(); calls != 1 || len(ctxErrs) != 0 {
		t.Fatalf("install calls=%d finished=%d, want one running install", calls, len(ctxErrs))
	}
	if cfg := held.cfgs[0]; cfg.Repository != "owner/repo" || cfg.ContainerLabelValue == "" {
		t.Fatalf("install got the wrong workspace config: %#v", cfg)
	}

	close(held.release)
	payload := cp.waitTiming(t)
	if payload["outcome"] != "success" {
		t.Fatalf("outcome = %v, want success", payload["outcome"])
	}
	phases, _ := payload["phases"].([]interface{})
	if len(phases) != 1 || phases[0].(map[string]interface{})["phase"] != "gh_cli" {
		t.Fatalf("phases = %v, want one gh_cli timing", payload["phases"])
	}
	if payload["_method"] != http.MethodPost || payload["_path"] != "/api/workspaces/ws-restart/lifecycle-timings" || payload["_authorization"] != "Bearer callback-token" {
		t.Fatalf("timing request = %v %v (%v), want POST to the workspace's lifecycle-timings with its callback token", payload["_method"], payload["_path"], payload["_authorization"])
	}
	if hasNodeEvent(s, "ws-restart", "workspace.gh_cli_failed") {
		t.Fatal("a successful install recorded a failure")
	}
}

// A failed install leaves the workspace running and is stored as an error.
func TestFailedGitHubCLIInstallLeavesWorkspaceHealthy(t *testing.T) {
	held := holdGitHubCLIInstall(t)
	held.err = errors.New("failed to install gh CLI in devcontainer: exit status 100")
	close(held.release)
	stubPrepareWorkspace(t)
	cp := newGitHubCLIControlPlane(t)
	s, token, finish := newRestartGenerationTestServer(t, "evicted")
	s.config.ControlPlaneURL = cp.URL
	s.config.CallbackToken = "callback-token"
	finish(nil)

	body := `{"evictionGeneration":"` + restartTestGeneration + `","expectedEvictionGeneration":""}`
	if rec := postWorkspaceReprovision(t, s, token, "restart", body); rec.Code != http.StatusAccepted {
		t.Fatalf("restart: %d %s", rec.Code, rec.Body.String())
	}
	payload := cp.waitTiming(t)
	if payload["outcome"] != "error" {
		t.Fatalf("outcome = %v, want error", payload["outcome"])
	}
	waitForWorkspaceStatus(t, s, "ws-restart", "running")
	if !hasNodeEvent(s, "ws-restart", "workspace.gh_cli_failed") {
		t.Fatal("the failed install left no node event")
	}
}

// Stopping the workspace through the real handler cancels a running install, and the
// cancelled install records nothing.
func TestStoppingWorkspaceCancelsGitHubCLIInstall(t *testing.T) {
	held := holdGitHubCLIInstall(t)
	cp := newGitHubCLIControlPlane(t)
	s, token, finish := newRestartGenerationTestServer(t, "running")
	defer finish(errors.New("test complete"))
	s.config.ControlPlaneURL = cp.URL
	s.config.CallbackToken = "callback-token"

	runtime, _ := s.getWorkspaceRuntime("ws-restart")
	s.startGitHubCLIInstall("ws-restart", s.workspaceBootstrapConfig(runtime, "callback-token"))
	held.waitStarted(t)

	rec := httptest.NewRecorder()
	s.handleStopWorkspace(rec, workspaceStopRequest(token, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("stop = %d %s", rec.Code, rec.Body.String())
	}
	waitForInstallsDone(t, s, "ws-restart")
	if _, ctxErrs, _ := held.snapshot(); len(ctxErrs) != 1 || !errors.Is(ctxErrs[0], context.Canceled) {
		t.Fatalf("install context after stop = %v, want cancelled", ctxErrs)
	}
	cp.assertNoTiming(t)
}

// Shutting the agent down cancels a running install.
func TestServerShutdownCancelsGitHubCLIInstall(t *testing.T) {
	held := holdGitHubCLIInstall(t)
	s := &Server{config: &config.Config{}, done: make(chan struct{}), workspaceEvents: map[string][]EventRecord{}}
	s.startGitHubCLIInstall("ws-1", config.Config{Repository: "https://github.com/acme/widgets"})
	held.waitStarted(t)
	close(s.done)
	waitForInstallsDone(t, s, "ws-1")
	if _, ctxErrs, _ := held.snapshot(); len(ctxErrs) != 1 || !errors.Is(ctxErrs[0], context.Canceled) {
		t.Fatalf("install context after shutdown = %v, want cancelled", ctxErrs)
	}
}

// A second setup of the same workspace cancels the first install and waits for it, so two
// installs never run in one container at once.
func TestNewGitHubCLIInstallSupersedesWithoutOverlap(t *testing.T) {
	held := holdGitHubCLIInstall(t)
	held.keepsRunning = true
	s := &Server{config: &config.Config{}, workspaceEvents: map[string][]EventRecord{}}
	cfg := config.Config{Repository: "https://github.com/acme/widgets"}
	s.startGitHubCLIInstall("ws-1", cfg)
	held.waitStarted(t)
	s.startGitHubCLIInstall("ws-1", cfg)
	time.Sleep(100 * time.Millisecond) // room for a second install to start too early
	close(held.release)
	held.waitStarted(t)
	waitForInstallsDone(t, s, "ws-1")
	calls, ctxErrs, overlap := held.snapshot()
	if calls != 2 || len(ctxErrs) != 2 {
		t.Fatalf("calls=%d finished=%d, want 2 and 2", calls, len(ctxErrs))
	}
	if overlap {
		t.Fatal("two installs ran at once")
	}
	if !errors.Is(ctxErrs[0], context.Canceled) || ctxErrs[1] != nil {
		t.Fatalf("install contexts = %v, want the first cancelled and the second live", ctxErrs)
	}
}

// Rule 71: every entry point hands the install a context of its own. The caller's context
// is cancelled as soon as setup returns (a finished HTTP request, an expired attempt), and
// the install must still be running with a live context afterwards.
func TestGitHubCLIInstallOutlivesTheCallersContext(t *testing.T) {
	cases := []struct {
		name string
		run  func(ctx context.Context, s *Server, runtime *WorkspaceRuntime) error
	}{
		{"provision (create, restart, rebuild, restore)", func(ctx context.Context, s *Server, runtime *WorkspaceRuntime) error {
			_, err := s.provisionWorkspaceRuntime(ctx, runtime)
			return err
		}},
		{"container recovery", func(ctx context.Context, s *Server, runtime *WorkspaceRuntime) error {
			return s.recoverWorkspaceRuntimeLocked(ctx, runtime)
		}},
		{"legacy boot bootstrap", func(ctx context.Context, s *Server, runtime *WorkspaceRuntime) error {
			original := runBootstrap
			runBootstrap = func(context.Context, *config.Config, *bootlog.Reporter) error { return nil }
			defer func() { runBootstrap = original }()
			cfg := s.workspaceBootstrapConfig(runtime, "callback-token")
			return s.BootstrapWorkspace(ctx, &cfg, nil)
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			held := holdGitHubCLIInstall(t)
			stubPrepareWorkspace(t)
			cp := newGitHubCLIControlPlane(t)
			s, _, finish := newRestartGenerationTestServer(t, "running")
			s.config.ControlPlaneURL = cp.URL
			s.config.CallbackToken = "callback-token"
			s.config.ContainerMode = true
			finish(nil)
			runtime, _ := s.getWorkspaceRuntime("ws-restart")

			ctx, cancel := context.WithCancel(context.Background())
			if err := tc.run(ctx, s, runtime); err != nil {
				t.Fatalf("setup: %v", err)
			}
			held.waitStarted(t)
			cancel() // the request is over
			time.Sleep(50 * time.Millisecond)
			close(held.release)
			payload := cp.waitTiming(t)
			if payload["outcome"] != "success" {
				t.Fatalf("outcome = %v, want success", payload["outcome"])
			}
			if _, ctxErrs, _ := held.snapshot(); len(ctxErrs) != 1 || ctxErrs[0] != nil {
				t.Fatalf("install context after the caller finished = %v, want live", ctxErrs)
			}
		})
	}
}

func waitForInstallsDone(t *testing.T, s *Server, workspaceID string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		s.gitHubCLIMu.Lock()
		_, running := s.gitHubCLIInstalls[workspaceID]
		s.gitHubCLIMu.Unlock()
		if !running {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("the GitHub CLI install never finished")
}

// Deletion (workspace_deletion.go), eviction (eviction.go) and agent shutdown
// (server_lifecycle.go) all stop the workspace's hosts through stopSessionHostsForWorkspaceWith,
// which must also cancel its install.
func TestDeletingOrEvictingWorkspaceCancelsGitHubCLIInstall(t *testing.T) {
	cases := []struct {
		name string
		stop func(s *Server, workspaceID string)
	}{
		{"deletion and shutdown", (*Server).stopSessionHostsForWorkspace},
		{"eviction", (*Server).stopSessionHostsForWorkspaceEviction},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			held := holdGitHubCLIInstall(t)
			s := &Server{config: &config.Config{}, workspaceEvents: map[string][]EventRecord{}}
			s.startGitHubCLIInstall("ws-1", config.Config{Repository: "https://github.com/acme/widgets"})
			s.startGitHubCLIInstall("ws-2", config.Config{Repository: "https://github.com/acme/widgets"})
			held.waitStarted(t)
			held.waitStarted(t)

			tc.stop(s, "ws-1")
			waitForInstallsDone(t, s, "ws-1")
			// Control: another workspace's install keeps running.
			s.gitHubCLIMu.Lock()
			_, otherRunning := s.gitHubCLIInstalls["ws-2"]
			s.gitHubCLIMu.Unlock()
			if !otherRunning {
				t.Fatal("stopping ws-1 ended ws-2's install")
			}
			close(held.release)
			waitForInstallsDone(t, s, "ws-2")
			_, ctxErrs, _ := held.snapshot()
			cancelled := 0
			for _, err := range ctxErrs {
				if errors.Is(err, context.Canceled) {
					cancelled++
				}
			}
			if len(ctxErrs) != 2 || cancelled != 1 {
				t.Fatalf("install contexts = %v, want exactly ws-1's cancelled", ctxErrs)
			}
		})
	}
}

// A third setup arriving while the second still waits for the first must not start before
// the first has ended, even though it cancels the second.
func TestThirdGitHubCLIInstallWaitsForTheFirst(t *testing.T) {
	held := holdGitHubCLIInstall(t)
	held.keepsRunning = true
	s := &Server{config: &config.Config{}, workspaceEvents: map[string][]EventRecord{}}
	cfg := config.Config{Repository: "https://github.com/acme/widgets"}
	s.startGitHubCLIInstall("ws-1", cfg)
	held.waitStarted(t)
	s.startGitHubCLIInstall("ws-1", cfg) // waits for the first
	s.startGitHubCLIInstall("ws-1", cfg) // cancels the second, which has not started
	time.Sleep(100 * time.Millisecond)   // room for the third to start too early
	if calls, _, _ := held.snapshot(); calls != 1 {
		t.Fatalf("%d installs started while the first was still running, want 1", calls)
	}
	close(held.release)
	held.waitStarted(t)
	waitForInstallsDone(t, s, "ws-1")
	calls, ctxErrs, overlap := held.snapshot()
	if overlap {
		t.Fatal("two installs ran at once")
	}
	if calls != 2 || len(ctxErrs) != 2 || ctxErrs[1] != nil {
		t.Fatalf("calls=%d contexts=%v, want the first and the third, the third live", calls, ctxErrs)
	}
}

// When setup finishes but the ready callback fails, the caller still runs the workspace
// (startWorkspaceProvision marks it running and retries the callback), so gh is still needed.
func TestGitHubCLIInstallStartsWhenOnlyTheReadyCallbackFailed(t *testing.T) {
	cases := []struct {
		name string
		run  func(ctx context.Context, s *Server, runtime *WorkspaceRuntime) error
	}{
		{"provision", func(ctx context.Context, s *Server, runtime *WorkspaceRuntime) error {
			_, err := s.provisionWorkspaceRuntime(ctx, runtime)
			return err
		}},
		{"container recovery", func(ctx context.Context, s *Server, runtime *WorkspaceRuntime) error {
			return s.recoverWorkspaceRuntimeLocked(ctx, runtime)
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, setupErr := range []error{
				&bootstrap.CallbackError{Err: errors.New("ready callback: 503"), Status: "running"},
				errors.New("devcontainer up failed"), // control: a failed setup installs nothing
			} {
				held := holdGitHubCLIInstall(t)
				original := prepareWorkspaceForRuntime
				t.Cleanup(func() { prepareWorkspaceForRuntime = original })
				prepareWorkspaceForRuntime = func(context.Context, *config.Config, bootstrap.ProvisionState, *bootlog.Reporter) (bool, error) {
					return false, setupErr
				}
				cp := newGitHubCLIControlPlane(t)
				s, _, finish := newRestartGenerationTestServer(t, "running")
				s.config.ControlPlaneURL = cp.URL
				s.config.CallbackToken = "callback-token"
				s.config.ContainerMode = true
				finish(nil)
				runtime, _ := s.getWorkspaceRuntime("ws-restart")

				if err := tc.run(context.Background(), s, runtime); !errors.Is(err, setupErr) {
					t.Fatalf("setup error = %v, want %v", err, setupErr)
				}
				prepareWorkspaceForRuntime = original
				var callbackErr *bootstrap.CallbackError
				if errors.As(setupErr, &callbackErr) {
					held.waitStarted(t)
					close(held.release)
					if payload := cp.waitTiming(t); payload["outcome"] != "success" {
						t.Fatalf("outcome = %v, want success", payload["outcome"])
					}
				} else {
					time.Sleep(100 * time.Millisecond)
					if calls, _, _ := held.snapshot(); calls != 0 {
						t.Fatalf("a failed setup started %d installs, want 0", calls)
					}
				}
			}
		})
	}
}

// An install that outlasts GitHubCLIInstallTimeout is stopped and stored as an error, not
// left running or reported as success.
func TestGitHubCLIInstallTimeoutIsRecordedAsFailed(t *testing.T) {
	held := holdGitHubCLIInstall(t) // never released: only the attempt timeout ends it
	cp := newGitHubCLIControlPlane(t)
	s, _, finish := newRestartGenerationTestServer(t, "running")
	defer finish(errors.New("test complete"))
	s.config.ControlPlaneURL = cp.URL
	s.config.CallbackToken = "callback-token"
	s.config.GitHubCLIInstallTimeout = 50 * time.Millisecond

	runtime, _ := s.getWorkspaceRuntime("ws-restart")
	s.startGitHubCLIInstall("ws-restart", s.workspaceBootstrapConfig(runtime, "callback-token"))
	held.waitStarted(t)
	payload := cp.waitTiming(t)
	if payload["outcome"] != "error" {
		t.Fatalf("outcome = %v, want error", payload["outcome"])
	}
	if _, ctxErrs, _ := held.snapshot(); len(ctxErrs) != 1 || !errors.Is(ctxErrs[0], context.DeadlineExceeded) {
		t.Fatalf("install context = %v, want the attempt deadline", ctxErrs)
	}
	if !hasNodeEvent(s, "ws-restart", "workspace.gh_cli_failed") {
		t.Fatal("the timed-out install left no node event")
	}
}

// A container that already has gh stores no timing, so install-time statistics stay install
// times. The install check itself still ran.
func TestGitHubCLIAlreadyPresentRecordsNoTiming(t *testing.T) {
	for _, outcome := range []bootstrap.GitHubCLIOutcome{bootstrap.GitHubCLIPresent, bootstrap.GitHubCLISkipped} {
		t.Run(string(outcome), func(t *testing.T) { assertGitHubCLIOutcomeRecordsNoTiming(t, outcome) })
	}
}

func assertGitHubCLIOutcomeRecordsNoTiming(t *testing.T, outcome bootstrap.GitHubCLIOutcome) {
	held := holdGitHubCLIInstall(t)
	held.outcome = outcome
	close(held.release)
	cp := newGitHubCLIControlPlane(t)
	s, _, finish := newRestartGenerationTestServer(t, "running")
	defer finish(errors.New("test complete"))
	s.config.ControlPlaneURL = cp.URL
	s.config.CallbackToken = "callback-token"

	runtime, _ := s.getWorkspaceRuntime("ws-restart")
	s.startGitHubCLIInstall("ws-restart", s.workspaceBootstrapConfig(runtime, "callback-token"))
	waitForInstallsDone(t, s, "ws-restart")
	if calls, ctxErrs, _ := held.snapshot(); calls != 1 || len(ctxErrs) != 1 || ctxErrs[0] != nil {
		t.Fatalf("install calls=%d ctxErrs=%v, want one completed check", calls, ctxErrs)
	}
	cp.assertNoTiming(t)
}

// A restart cancels the running install as soon as it is accepted, before the rebuild
// runs, so the old install does not hold the container's package lock through it.
func TestRestartCancelsTheRunningGitHubCLIInstallBeforeProvisioning(t *testing.T) {
	held := holdGitHubCLIInstall(t)
	prepareEntered := make(chan struct{}, 1)
	releasePrepare := make(chan struct{})
	original := prepareWorkspaceForRuntime
	prepareWorkspaceForRuntime = func(ctx context.Context, cfg *config.Config, _ bootstrap.ProvisionState, _ *bootlog.Reporter) (bool, error) {
		prepareEntered <- struct{}{}
		select {
		case <-releasePrepare:
		case <-ctx.Done():
		}
		cfg.ContainerUser = "vscode"
		return false, nil
	}
	t.Cleanup(func() { prepareWorkspaceForRuntime = original })
	cp := newGitHubCLIControlPlane(t)
	s, token, finish := newRestartGenerationTestServer(t, "evicted")
	s.config.ControlPlaneURL = cp.URL
	s.config.CallbackToken = "callback-token"
	finish(nil)

	runtime, _ := s.getWorkspaceRuntime("ws-restart")
	s.startGitHubCLIInstall("ws-restart", s.workspaceBootstrapConfig(runtime, "callback-token"))
	held.waitStarted(t)

	body := `{"evictionGeneration":"` + restartTestGeneration + `","expectedEvictionGeneration":""}`
	if rec := postWorkspaceReprovision(t, s, token, "restart", body); rec.Code != http.StatusAccepted {
		t.Fatalf("restart: %d %s", rec.Code, rec.Body.String())
	}
	select {
	case <-prepareEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("the restart never started provisioning")
	}
	// Provisioning is held: only the restart itself can have cancelled the old install.
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, ctxErrs, _ := held.snapshot(); len(ctxErrs) == 1 {
			if !errors.Is(ctxErrs[0], context.Canceled) {
				t.Fatalf("old install context = %v, want cancelled", ctxErrs[0])
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the old install was still running while the restart provisioned")
		}
		time.Sleep(5 * time.Millisecond)
	}
	close(releasePrepare)
	close(held.release)
	waitForWorkspaceStatus(t, s, "ws-restart", "running")
	waitForInstallsDone(t, s, "ws-restart")
}
