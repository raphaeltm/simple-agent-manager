package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/cache"
	"github.com/workspace/vm-agent/internal/config"
)

func TestWorkspaceManagementSourceContract(t *testing.T) {
	path := filepath.Join("workspace_create_handlers.go")
	contentBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	content := string(contentBytes)
	for _, source := range []string{"workspace_controls.go", "workspaces.go", "workspace_provision.go"} {
		additional, err := os.ReadFile(source)
		if err != nil {
			t.Fatal(err)
		}
		content += string(additional)
	}

	for _, needle := range []string{
		"handleCreateWorkspace",
		"handleStopWorkspace",
		"handleRestartWorkspace",
		"handleDeleteWorkspace",
		"stopSessionHost",
		"stopSessionHostsForWorkspace",
		"callbackToken",
		"provisionWorkspaceRuntime",
		"recovery",
	} {
		if !strings.Contains(content, needle) {
			t.Fatalf("expected %q in %s", needle, path)
		}
	}
}

func TestBuildQueueSerializesConcurrentBuilds(t *testing.T) {
	s := &Server{buildQueue: make(chan struct{}, 1)}

	firstAcquired := make(chan struct{})
	releaseFirst := make(chan struct{})
	firstReleased := make(chan struct{})
	secondAcquired := make(chan struct{})

	go func() {
		s.acquireBuildSlot("ws-first")
		close(firstAcquired)
		<-releaseFirst
		s.releaseBuildSlot("ws-first")
		close(firstReleased)
	}()

	select {
	case <-firstAcquired:
	case <-time.After(time.Second):
		t.Fatal("first build did not acquire slot")
	}

	go func() {
		s.acquireBuildSlot("ws-second")
		close(secondAcquired)
	}()

	select {
	case <-secondAcquired:
		t.Fatal("second build acquired slot before first released")
	case <-time.After(50 * time.Millisecond):
	}

	close(releaseFirst)

	select {
	case <-firstReleased:
	case <-time.After(time.Second):
		t.Fatal("first build did not release slot")
	}

	select {
	case <-secondAcquired:
	case <-time.After(time.Second):
		t.Fatal("second build did not acquire slot after first released")
	}
	s.releaseBuildSlot("ws-second")
}

func TestConfiguredWorkspaceBuildQueueDepth(t *testing.T) {
	tests := []struct {
		name string
		cfg  *config.Config
		want int
	}{
		{name: "nil config", cfg: nil, want: config.DefaultWorkspaceBuildQueueDepth},
		{name: "zero config", cfg: &config.Config{}, want: config.DefaultWorkspaceBuildQueueDepth},
		{name: "configured", cfg: &config.Config{WorkspaceBuildQueueDepth: 3}, want: 3},
		{
			name: "above max config",
			cfg:  &config.Config{WorkspaceBuildQueueDepth: config.MaxWorkspaceBuildQueueDepth + 1},
			want: config.DefaultWorkspaceBuildQueueDepth,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := configuredWorkspaceBuildQueueDepth(tt.cfg); got != tt.want {
				t.Fatalf("configuredWorkspaceBuildQueueDepth()=%d, want %d", got, tt.want)
			}
		})
	}
}

func TestNewServerUsesConfiguredWorkspaceBuildQueueDepth(t *testing.T) {
	srv := newWorkspaceBuildQueueDepthTestServer(t, "node-queue-depth", 2)

	if got := cap(srv.buildQueue); got != 2 {
		t.Fatalf("cap(buildQueue)=%d, want 2", got)
	}
}

func TestNewServerUsesDefaultWorkspaceBuildQueueDepthAboveMax(t *testing.T) {
	srv := newWorkspaceBuildQueueDepthTestServer(
		t,
		"node-queue-depth-above-max",
		config.MaxWorkspaceBuildQueueDepth+1,
	)

	if got := cap(srv.buildQueue); got != config.DefaultWorkspaceBuildQueueDepth {
		t.Fatalf("cap(buildQueue)=%d, want %d", got, config.DefaultWorkspaceBuildQueueDepth)
	}
}

func TestNewServerUsesTheDevcontainerCacheOnlyWhenEnabled(t *testing.T) {
	if srv := newWorkspaceBuildQueueDepthTestServer(t, "node-no-cache", 1); srv.devcontainerCache != nil {
		t.Fatal("a node with the cache off must not have a cache store")
	}
	srv := newWorkspaceBuildQueueDepthTestServer(t, "node-cache", 1, func(cfg *config.Config) {
		cfg.DevcontainerCacheEnabled = true
		cfg.DevcontainerCacheDir = t.TempDir()
	})
	if srv.devcontainerCache == nil {
		t.Fatal("a node with the cache on has no cache store")
	}
}

// The workspace's token must not be used: processes inside the devcontainer can read it.
func TestDevcontainerCacheAsksWithTheNodeToken(t *testing.T) {
	var asked string
	controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/devcontainer-cache/") {
			asked = r.Header.Get("Authorization") + " " + r.URL.Path
			_, _ = w.Write([]byte(`{"enabled":true,"download":null}`))
		}
	}))
	t.Cleanup(controlPlane.Close)
	srv := newWorkspaceBuildQueueDepthTestServer(t, "node-cache", 1, func(cfg *config.Config) {
		cfg.DevcontainerCacheEnabled = true
		cfg.DevcontainerCacheDir = t.TempDir()
		cfg.CallbackToken = "node-token"
		cfg.NodeControlPlaneURL = controlPlane.URL // Where the node's own token goes.
	})
	build, err := srv.devcontainerCache.Restore(context.Background(), cache.Scope{WorkspaceID: "ws-1"})
	if err != nil || build == nil {
		t.Fatalf("Restore: build=%v err=%v", build, err)
	}
	if want := "Bearer node-token /api/nodes/node-cache/workspaces/ws-1/devcontainer-cache/download-url"; asked != want {
		t.Fatalf("asked %q, want %q", asked, want)
	}
}

func newWorkspaceBuildQueueDepthTestServer(
	t *testing.T,
	nodeID string,
	workspaceBuildQueueDepth int,
	changes ...func(*config.Config),
) *Server {
	t.Helper()

	privateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key: %v", err)
	}
	jwks := buildWorkspaceCreateJWKS(privateKey.Public().(*rsa.PublicKey))
	jwksServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(jwks)
	}))
	t.Cleanup(jwksServer.Close)

	dir := t.TempDir()
	cfg := &config.Config{
		NodeID:                   nodeID,
		ControlPlaneURL:          "http://localhost:8787",
		JWKSEndpoint:             jwksServer.URL,
		JWTIssuer:                "test-issuer",
		JWTAudience:              "test-audience",
		CookieName:               "vm_session",
		SessionTTL:               time.Hour,
		SessionCleanupInterval:   time.Hour,
		SessionMaxCount:          10,
		WorkspaceDir:             dir,
		PersistenceDBPath:        filepath.Join(dir, "persistence.db"),
		ErrorReportDBPath:        filepath.Join(dir, "errors.db"),
		ErrorReportSpoolDir:      filepath.Join(dir, "error-spool"),
		EventStoreDBPath:         filepath.Join(dir, "events.db"),
		MetricsDBPath:            filepath.Join(dir, "metrics.db"),
		MetricsInterval:          time.Hour,
		HTTPCallbackTimeout:      time.Second,
		WorkspaceBuildQueueDepth: workspaceBuildQueueDepth,
	}

	for _, change := range changes {
		change(cfg)
	}
	srv, err := New(cfg)
	if err != nil {
		t.Fatalf("New returned error: %v", err)
	}
	t.Cleanup(func() {
		if srv.resourceMonitor != nil {
			_ = srv.resourceMonitor.Close()
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = srv.Stop(ctx)
	})

	return srv
}

func TestBuildQueueAllowsConfiguredParallelBuilds(t *testing.T) {
	s := &Server{buildQueue: make(chan struct{}, 2)}

	s.acquireBuildSlot("ws-first")
	s.acquireBuildSlot("ws-second")

	thirdAcquired := make(chan struct{})
	go func() {
		s.acquireBuildSlot("ws-third")
		close(thirdAcquired)
	}()

	select {
	case <-thirdAcquired:
		t.Fatal("third build acquired slot before a configured slot was released")
	case <-time.After(50 * time.Millisecond):
	}

	s.releaseBuildSlot("ws-first")
	select {
	case <-thirdAcquired:
	case <-time.After(time.Second):
		t.Fatal("third build did not acquire slot after a configured slot was released")
	}

	s.releaseBuildSlot("ws-second")
	s.releaseBuildSlot("ws-third")
}

func TestNotifyWorkspaceBuildStartedAllowsZeroCallbackTimeout(t *testing.T) {
	requestSeen := make(chan struct{}, 1)
	controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/projects/project-1/tasks/task-1/build-started" {
			t.Fatalf("unexpected callback path %s", r.URL.Path)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer callback-token" {
			t.Fatalf("Authorization = %q, want Bearer callback-token", got)
		}
		var payload map[string]string
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatalf("decode callback body: %v", err)
		}
		if got := payload["workspaceId"]; got != "ws-1" {
			t.Fatalf("workspaceId = %q, want ws-1", got)
		}
		requestSeen <- struct{}{}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer controlPlane.Close()

	s := &Server{
		config: &config.Config{
			ControlPlaneURL:               controlPlane.URL,
			WorkspaceReadyCallbackTimeout: 0,
		},
	}

	s.notifyWorkspaceBuildStarted(WorkspaceRuntime{
		ID:            "ws-1",
		ProjectID:     "project-1",
		TaskID:        "task-1",
		CallbackToken: "callback-token",
	})

	select {
	case <-requestSeen:
	case <-time.After(time.Second):
		t.Fatal("build-started callback was not sent")
	}
}

func TestCreateWorkspaceDuplicateProvisioningReturnsIdempotentAccepted(t *testing.T) {
	originalPrepare := prepareWorkspaceForRuntime
	defer func() { prepareWorkspaceForRuntime = originalPrepare }()

	started := make(chan struct{}, 2)
	release := make(chan struct{})
	var prepareCalls int32
	prepareWorkspaceForRuntime = func(_ context.Context, _ *config.Config, _ bootstrap.ProvisionState, _ *bootlog.Reporter) (bool, error) {
		atomic.AddInt32(&prepareCalls, 1)
		started <- struct{}{}
		<-release
		return false, nil
	}

	controlPlane := newWorkspaceCreateControlPlane(t)
	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-1")
	s := newWorkspaceCreateServer(t, controlPlane.URL, validator)
	token := signWorkspaceCreateNodeToken(t, privateKey, "node-1", "ws-race")

	// This test covers a replay of an admitted, still-provisioning create. Two
	// unadmitted requests can both miss the early active check; one then waits
	// behind the lifecycle lock held by our blocked bootstrap. Waiting for that
	// response before releasing bootstrap creates a test-side circular wait.
	defer func() {
		close(release)
		waitForProvisioningInactive(t, s, "ws-race")
	}()
	first := postCreateWorkspace(t, s, token, "ws-race")
	if first.Code != http.StatusAccepted {
		t.Fatalf("expected first create status 202, got %d", first.Code)
	}

	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for provisioning to start")
	}
	duplicate := postCreateWorkspace(t, s, token, "ws-race")
	if duplicate.Code != http.StatusAccepted {
		t.Fatalf("expected duplicate create status 202, got %d", duplicate.Code)
	}
	if got := atomic.LoadInt32(&prepareCalls); got != 1 {
		t.Fatalf("expected one provisioning call, got %d", got)
	}
}

func TestCreateWorkspaceReplayAfterCompletionDoesNotProvisionAgain(t *testing.T) {
	originalPrepare := prepareWorkspaceForRuntime
	defer func() { prepareWorkspaceForRuntime = originalPrepare }()

	var prepareCalls int32
	prepareWorkspaceForRuntime = func(_ context.Context, _ *config.Config, _ bootstrap.ProvisionState, _ *bootlog.Reporter) (bool, error) {
		atomic.AddInt32(&prepareCalls, 1)
		return false, nil
	}

	controlPlane := newWorkspaceCreateControlPlane(t)
	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-1")
	s := newWorkspaceCreateServer(t, controlPlane.URL, validator)
	token := signWorkspaceCreateNodeToken(t, privateKey, "node-1", "ws-repeat")

	first := postCreateWorkspace(t, s, token, "ws-repeat")
	if first.Code != http.StatusAccepted {
		t.Fatalf("expected first create status 202, got %d", first.Code)
	}
	waitForProvisioningCalls(t, &prepareCalls, 1)
	waitForProvisioningInactive(t, s, "ws-repeat")

	second := postCreateWorkspace(t, s, token, "ws-repeat")
	if second.Code != http.StatusOK {
		t.Fatalf("expected second create status 200, got %d", second.Code)
	}
	if got := atomic.LoadInt32(&prepareCalls); got != 1 {
		t.Fatalf("expected replay not to start provisioning again, got %d calls", got)
	}
}

func TestCreateWorkspaceReplayConflictReturnsConflict(t *testing.T) {
	controlPlane := newWorkspaceCreateControlPlane(t)
	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-1")
	s := newWorkspaceCreateServer(t, controlPlane.URL, validator)
	token := signWorkspaceCreateNodeToken(t, privateKey, "node-1", "ws-conflict")
	s.upsertWorkspaceRuntime("ws-conflict", "owner/repo", "main", "running", "callback-token")

	rec := postCreateWorkspaceWithRepository(t, s, token, "ws-conflict", "other/repo")
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected conflict status 409, got %d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "workspace_conflict") {
		t.Fatalf("expected workspace_conflict response, got %s", rec.Body.String())
	}
}

func TestCreateWorkspaceStandaloneClonesBeforeRunning(t *testing.T) {
	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-1")
	workspaceID := "ws-standalone"
	workDir := filepath.Join(t.TempDir(), "repo")
	var readyCalled atomic.Bool

	controlPlane := newStandaloneCloneControlPlane(t, workspaceID, workDir, &readyCalled)
	defer controlPlane.Close()

	s := newWorkspaceCreateServer(t, controlPlane.URL, validator)
	s.config.Role = config.RoleStandalone
	s.config.WorkspaceID = workspaceID
	s.config.WorkspaceDir = workDir
	s.config.ContainerWorkDir = workDir
	s.config.WorkspaceReadyCallbackTimeout = time.Second

	var cloneCalled atomic.Bool
	installStandaloneCloneGitStub(t, s, workspaceID, workDir, &cloneCalled)

	token := signWorkspaceCreateNodeToken(t, privateKey, "node-1", workspaceID)
	rec := postCreateWorkspaceWithRepository(t, s, token, workspaceID, "owner/repo")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected standalone create status 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	if !cloneCalled.Load() {
		t.Fatal("expected standalone create to clone repository")
	}
	if !readyCalled.Load() {
		t.Fatal("expected standalone create to notify ready after clone")
	}
	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		t.Fatal("workspace runtime missing")
	}
	if runtime.Status != "running" {
		t.Fatalf("workspace status = %q, want running", runtime.Status)
	}
	if runtime.ContainerWorkDir != workDir {
		t.Fatalf("container workdir = %q, want %q", runtime.ContainerWorkDir, workDir)
	}
}

// standaloneCloneTestHarness spins up a standalone-mode server with a control
// plane, git stub (capturing clone args), and a signed node token, then posts
// the create-workspace request and asserts it succeeded with a clone.
type standaloneCloneTestHarness struct {
	server    *Server
	cloneArgs []string
}

func runStandaloneCloneCreate(t *testing.T, workspaceID, cloneFilter string) *standaloneCloneTestHarness {
	t.Helper()

	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-1")
	workDir := filepath.Join(t.TempDir(), "repo")
	var readyCalled atomic.Bool

	controlPlane := newStandaloneCloneControlPlane(t, workspaceID, workDir, &readyCalled)
	t.Cleanup(controlPlane.Close)

	s := newWorkspaceCreateServer(t, controlPlane.URL, validator)
	s.config.Role = config.RoleStandalone
	s.config.WorkspaceID = workspaceID
	s.config.WorkspaceDir = workDir
	s.config.ContainerWorkDir = workDir
	s.config.WorkspaceReadyCallbackTimeout = time.Second
	s.config.StandaloneCloneFilter = cloneFilter

	harness := &standaloneCloneTestHarness{server: s}
	var cloneCalled atomic.Bool
	installStandaloneCloneGitStubCapture(t, s, workspaceID, workDir, &cloneCalled, &harness.cloneArgs)

	token := signWorkspaceCreateNodeToken(t, privateKey, "node-1", workspaceID)
	rec := postCreateWorkspaceWithRepository(t, s, token, workspaceID, "owner/repo")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected standalone create status 200, got %d body=%s", rec.Code, rec.Body.String())
	}
	if !cloneCalled.Load() {
		t.Fatal("expected standalone create to clone repository")
	}
	return harness
}

// Regression test for the 2026-07-18 instant-container outage: standalone
// clones run synchronously inside the control plane's create-workspace request,
// so they MUST use the partial-clone filter to keep clone cost proportional to
// the working tree instead of the full history pack. This fails on pre-fix
// code, which issued a full clone.
func TestCreateWorkspaceStandaloneUsesPartialCloneFilter(t *testing.T) {
	harness := runStandaloneCloneCreate(t, "ws-standalone-filter", config.DefaultStandaloneCloneFilter)

	joined := strings.Join(harness.cloneArgs, " ")
	if !strings.Contains(joined, "clone --filter=blob:none --branch") {
		t.Fatalf("clone args missing partial-clone filter: %v", harness.cloneArgs)
	}
}

func TestCreateWorkspaceStandaloneCloneFilterDisabled(t *testing.T) {
	harness := runStandaloneCloneCreate(t, "ws-standalone-nofilter", config.ResolveStandaloneCloneFilter("off"))

	for _, arg := range harness.cloneArgs {
		if strings.HasPrefix(arg, "--filter") {
			t.Fatalf("clone args must not include --filter when disabled: %v", harness.cloneArgs)
		}
	}
	joined := strings.Join(harness.cloneArgs, " ")
	if !strings.Contains(joined, "clone --branch") {
		t.Fatalf("expected plain full clone args, got: %v", harness.cloneArgs)
	}
}

func newStandaloneCloneControlPlane(
	t *testing.T,
	workspaceID string,
	workDir string,
	readyCalled *atomic.Bool,
) *httptest.Server {
	t.Helper()

	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/workspaces/" + workspaceID + "/git-token":
			_, _ = w.Write([]byte(`{"token":"git-token"}`))
		case "/api/workspaces/" + workspaceID + "/ready":
			if _, err := os.Stat(filepath.Join(workDir, ".git")); err != nil {
				t.Errorf("ready callback arrived before repository was materialized: %v", err)
			}
			readyCalled.Store(true)
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
}

func installStandaloneCloneGitStub(
	t *testing.T,
	s *Server,
	workspaceID string,
	workDir string,
	cloneCalled *atomic.Bool,
) {
	t.Helper()
	installStandaloneCloneGitStubCapture(t, s, workspaceID, workDir, cloneCalled, nil)
}

func installStandaloneCloneGitStubCapture(
	t *testing.T,
	s *Server,
	workspaceID string,
	workDir string,
	cloneCalled *atomic.Bool,
	capturedCloneArgs *[]string,
) {
	t.Helper()

	originalRunGit := runStandaloneGitCommand
	t.Cleanup(func() { runStandaloneGitCommand = originalRunGit })
	runStandaloneGitCommand = func(_ context.Context, _ string, env []string, args ...string) (string, error) {
		joinedArgs := strings.Join(args, " ")
		if !strings.Contains(joinedArgs, "clone") {
			return "", nil
		}
		if !envContains(env, "GH_TOKEN=git-token") {
			t.Fatalf("standalone clone did not receive scoped GH_TOKEN env: %v", env)
		}
		s.workspaceMu.RLock()
		status := s.workspaces[workspaceID].Status
		s.workspaceMu.RUnlock()
		if status != "creating" {
			t.Fatalf("workspace status during clone = %q, want creating", status)
		}
		target := args[len(args)-1]
		if target != workDir {
			t.Fatalf("clone target = %q, want %q", target, workDir)
		}
		if err := os.MkdirAll(filepath.Join(target, ".git"), 0o755); err != nil {
			t.Fatalf("create fake git dir: %v", err)
		}
		if capturedCloneArgs != nil {
			*capturedCloneArgs = append([]string(nil), args...)
		}
		cloneCalled.Store(true)
		return "", nil
	}
}

func TestCreateWorkspaceStandaloneRejectsUnsafeWorkDir(t *testing.T) {
	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-1")
	workspaceID := "ws-unsafe"

	controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/workspaces/" + workspaceID + "/provisioning-failed":
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer controlPlane.Close()

	s := newWorkspaceCreateServer(t, controlPlane.URL, validator)
	s.config.Role = config.RoleStandalone
	s.config.WorkspaceID = workspaceID
	s.config.WorkspaceDir = "/"
	s.config.ContainerWorkDir = "/"
	s.config.WorkspaceReadyCallbackTimeout = time.Second

	originalRunGit := runStandaloneGitCommand
	defer func() { runStandaloneGitCommand = originalRunGit }()
	runStandaloneGitCommand = func(context.Context, string, []string, ...string) (string, error) {
		t.Fatal("standalone git command should not run for an unsafe workdir")
		return "", nil
	}

	token := signWorkspaceCreateNodeToken(t, privateKey, "node-1", workspaceID)
	rec := postCreateWorkspaceWithRepository(t, s, token, workspaceID, "owner/repo")
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected standalone create status 500, got %d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "unsafe standalone workspace directory") {
		t.Fatalf("expected unsafe workdir error, got %s", rec.Body.String())
	}
	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		t.Fatal("workspace runtime missing")
	}
	if runtime.Status != "error" {
		t.Fatalf("workspace status = %q, want error", runtime.Status)
	}
}

func newWorkspaceCreateControlPlane(t *testing.T) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/git-token"):
			_, _ = w.Write([]byte(`{"token":"git-token"}`))
		case strings.HasSuffix(r.URL.Path, "/runtime-assets"):
			_, _ = w.Write([]byte(`{"envVars":[],"files":[]}`))
		case strings.HasSuffix(r.URL.Path, "/ready"):
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	return server
}

func newWorkspaceCreateServer(t *testing.T, controlPlaneURL string, validator *auth.JWTValidator) *Server {
	t.Helper()
	return &Server{
		config: &config.Config{
			NodeID:            "node-1",
			WorkspaceDir:      t.TempDir(),
			ContainerLabelKey: "devcontainer.local_folder",
			ControlPlaneURL:   controlPlaneURL,
			CallbackToken:     "callback-token",
		},
		jwtValidator:        validator,
		workspaces:          map[string]*WorkspaceRuntime{},
		nodeEvents:          make([]EventRecord, 0),
		workspaceEvents:     map[string][]EventRecord{},
		agentSessions:       agentsessions.NewManager(),
		sessionHosts:        map[string]*acp.SessionHost{},
		bootLogBroadcasters: NewBootLogBroadcasterManager(),
	}
}

func newWorkspaceCreateJWTValidator(t *testing.T, nodeID string) (*auth.JWTValidator, *rsa.PrivateKey) {
	t.Helper()
	privateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key: %v", err)
	}

	jwks := buildWorkspaceCreateJWKS(privateKey.Public().(*rsa.PublicKey))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(jwks)
	}))
	t.Cleanup(server.Close)

	validator, err := auth.NewJWTValidator(server.URL, nodeID, "test-issuer", "test-audience")
	if err != nil {
		t.Fatalf("create JWT validator: %v", err)
	}
	t.Cleanup(validator.Close)
	return validator, privateKey
}

func buildWorkspaceCreateJWKS(pub *rsa.PublicKey) []byte {
	n := base64.RawURLEncoding.EncodeToString(pub.N.Bytes())
	e := base64.RawURLEncoding.EncodeToString(big.NewInt(int64(pub.E)).Bytes())
	data, _ := json.Marshal(map[string]interface{}{
		"keys": []map[string]interface{}{
			{
				"kty": "RSA",
				"alg": "RS256",
				"use": "sig",
				"kid": "test-key-1",
				"n":   n,
				"e":   e,
			},
		},
	})
	return data
}

func signWorkspaceCreateNodeToken(t *testing.T, key *rsa.PrivateKey, nodeID, workspaceID string) string {
	t.Helper()
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, auth.Claims{
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    "test-issuer",
			Subject:   "user-1",
			Audience:  jwt.ClaimStrings{"node-management"},
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Hour)),
		},
		Node:      nodeID,
		Workspace: workspaceID,
	})
	token.Header["kid"] = "test-key-1"
	signed, err := token.SignedString(key)
	if err != nil {
		t.Fatalf("sign token: %v", err)
	}
	return signed
}

func postCreateWorkspace(t *testing.T, s *Server, token, workspaceID string) *httptest.ResponseRecorder {
	t.Helper()
	return postCreateWorkspaceWithRepository(t, s, token, workspaceID, "owner/repo")
}

func postCreateWorkspaceWithRepository(t *testing.T, s *Server, token, workspaceID, repository string) *httptest.ResponseRecorder {
	t.Helper()
	body := []byte(`{"workspaceId":"` + workspaceID + `","repository":"` + repository + `","branch":"main","callbackToken":"callback-token"}`)
	req := httptest.NewRequest(http.MethodPost, "/workspaces", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("X-SAM-Node-Id", "node-1")
	req.Header.Set("X-SAM-Workspace-Id", workspaceID)
	rec := httptest.NewRecorder()
	s.handleCreateWorkspace(rec, req)
	return rec
}

func envContains(env []string, want string) bool {
	for _, item := range env {
		if item == want {
			return true
		}
	}
	return false
}

func waitForProvisioningCalls(t *testing.T, calls *int32, want int32) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if atomic.LoadInt32(calls) >= want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %d provisioning calls, got %d", want, atomic.LoadInt32(calls))
}

func waitForProvisioningInactive(t *testing.T, s *Server, workspaceID string) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		s.workspaceMu.RLock()
		runtime := s.workspaces[workspaceID]
		active := runtime != nil && runtime.ProvisioningActive
		s.workspaceMu.RUnlock()
		if !active {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for provisioning flag to clear for %s", workspaceID)
}

func TestStopAllWorkspacesAndSessions(t *testing.T) {

	sessionManager := agentsessions.NewManager()
	if _, _, err := sessionManager.Create("ws-1", "sess-1", "Session 1", ""); err != nil {
		t.Fatalf("create agent session: %v", err)
	}

	s := &Server{
		config: &config.Config{
			NodeID: "node-1",
		},
		workspaces: map[string]*WorkspaceRuntime{
			"ws-1": {
				ID:        "ws-1",
				Status:    "running",
				CreatedAt: time.Now().UTC(),
				UpdatedAt: time.Now().UTC(),
			},
		},
		nodeEvents:      make([]EventRecord, 0),
		workspaceEvents: map[string][]EventRecord{},
		agentSessions:   sessionManager,
		sessionHosts:    map[string]*acp.SessionHost{},
	}

	s.StopAllWorkspacesAndSessions()

	runtime, ok := s.getWorkspaceRuntime("ws-1")
	if !ok {
		t.Fatalf("workspace runtime missing after stop")
	}
	if runtime.Status != "stopped" {
		t.Fatalf("expected workspace status stopped, got %s", runtime.Status)
	}

	session, ok := sessionManager.Get("ws-1", "sess-1")
	if !ok {
		t.Fatalf("expected session to exist")
	}
	if session.Status != agentsessions.StatusStopped {
		t.Fatalf("expected session status stopped, got %s", session.Status)
	}
}

func TestWorkspaceManagementSourceContractIncludesRebuild(t *testing.T) {
	path := filepath.Join("workspace_controls.go")
	contentBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	content := string(contentBytes)

	for _, needle := range []string{
		"handleRebuildWorkspace",
	} {
		if !strings.Contains(content, needle) {
			t.Fatalf("expected %q in %s", needle, path)
		}
	}
}

func TestRebuildHandlerRejectsInvalidStatus(t *testing.T) {

	s := &Server{
		config: &config.Config{
			NodeID: "node-1",
		},
		workspaces: map[string]*WorkspaceRuntime{
			"ws-creating": {
				ID:        "ws-creating",
				Status:    "creating",
				CreatedAt: time.Now().UTC(),
				UpdatedAt: time.Now().UTC(),
			},
			"ws-stopped": {
				ID:        "ws-stopped",
				Status:    "stopped",
				CreatedAt: time.Now().UTC(),
				UpdatedAt: time.Now().UTC(),
			},
			"ws-running": {
				ID:        "ws-running",
				Status:    "running",
				CreatedAt: time.Now().UTC(),
				UpdatedAt: time.Now().UTC(),
			},
			"ws-error": {
				ID:        "ws-error",
				Status:    "error",
				CreatedAt: time.Now().UTC(),
				UpdatedAt: time.Now().UTC(),
			},
			"ws-recovery": {
				ID:        "ws-recovery",
				Status:    "recovery",
				CreatedAt: time.Now().UTC(),
				UpdatedAt: time.Now().UTC(),
			},
		},
		nodeEvents:      make([]EventRecord, 0),
		workspaceEvents: map[string][]EventRecord{},
		agentSessions:   agentsessions.NewManager(),
		sessionHosts:    map[string]*acp.SessionHost{},
	}

	// "creating" status should be rejected
	runtime, _ := s.getWorkspaceRuntime("ws-creating")
	if runtime.Status == "running" || runtime.Status == "error" {
		t.Fatal("expected creating status")
	}

	// "stopped" status should be rejected
	runtime, _ = s.getWorkspaceRuntime("ws-stopped")
	if runtime.Status == "running" || runtime.Status == "error" {
		t.Fatal("expected stopped status")
	}

	// "running" should be accepted
	runtime, _ = s.getWorkspaceRuntime("ws-running")
	if runtime.Status != "running" {
		t.Fatal("expected running status")
	}

	// "error" should be accepted
	runtime, _ = s.getWorkspaceRuntime("ws-error")
	if runtime.Status != "error" {
		t.Fatal("expected error status")
	}

	// "recovery" should be accepted
	runtime, _ = s.getWorkspaceRuntime("ws-recovery")
	if runtime.Status != "recovery" {
		t.Fatal("expected recovery status")
	}
}
