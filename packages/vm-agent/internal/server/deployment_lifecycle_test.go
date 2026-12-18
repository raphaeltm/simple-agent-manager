package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/deploy"
)

func TestHandleTeardownDeploymentEnvironment(t *testing.T) {
	dir := t.TempDir()
	disk, err := deploy.NewDiskState(filepath.Join(dir, "state"))
	if err != nil {
		t.Fatalf("NewDiskState: %v", err)
	}
	if err := disk.WriteRelease(
		&deploy.ReleaseState{Seq: 4, EnvironmentID: "env-1", NodeID: "node-1", Status: deploy.StatusApplied},
		"services: {}\n",
		"env-1.apps.example.com {\n\treverse_proxy 127.0.0.1:35000\n}\n",
	); err != nil {
		t.Fatalf("WriteRelease: %v", err)
	}
	if err := disk.SetCurrent(4); err != nil {
		t.Fatalf("SetCurrent: %v", err)
	}

	activeDir := filepath.Join(dir, "active")
	sitesDir := filepath.Join(activeDir, "sites")
	if err := os.MkdirAll(sitesDir, 0755); err != nil {
		t.Fatalf("mkdir sites: %v", err)
	}
	if err := os.WriteFile(filepath.Join(sitesDir, "env-1.caddy"), []byte("env-1"), 0644); err != nil {
		t.Fatalf("write env snippet: %v", err)
	}

	composeLog := filepath.Join(dir, "compose.log")
	composeScript := filepath.Join(dir, "compose.sh")
	if err := os.WriteFile(composeScript, []byte("#!/bin/sh\nprintf '%s\\n' \"$@\" >> \"$COMPOSE_LOG\"\n"), 0755); err != nil {
		t.Fatalf("write compose script: %v", err)
	}
	reloadScript := filepath.Join(dir, "reload.sh")
	if err := os.WriteFile(reloadScript, []byte("#!/bin/sh\nexit 0\n"), 0755); err != nil {
		t.Fatalf("write reload script: %v", err)
	}
	t.Setenv("COMPOSE_LOG", composeLog)

	validator, key := newWorkspaceCreateJWTValidator(t, "node-1")
	engine := deploy.NewEngine(disk, nil, deploy.EngineConfig{
		EnvironmentID:      "env-1",
		NodeID:             "node-1",
		ComposeCmd:         composeScript,
		DockerCmd:          composeScript,
		ComposeProjectName: "sam-env-env-1",
		CaddyfilePath:      filepath.Join(activeDir, "Caddyfile"),
		CaddyReloadCmd:     reloadScript,
	})
	s := &Server{
		config: &config.Config{
			Role:          config.RoleDeployment,
			NodeID:        "node-1",
			DeployBaseDir: filepath.Join(dir, "deploy"),
		},
		jwtValidator:  validator,
		deployEngines: map[string]*deploy.Engine{"env-1": engine},
		deployRetiring: map[string]bool{
			"env-1": true,
		},
	}

	mux := http.NewServeMux()
	s.setupRoutes(mux)
	req := httptest.NewRequest(http.MethodPost, "/deployment/environments/env-1/teardown", nil)
	req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, key, "node-1", ""))
	req.Header.Set("X-SAM-Node-Id", "node-1")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(sitesDir, "env-1.caddy")); !os.IsNotExist(err) {
		t.Fatalf("expected active Caddy snippet removed, stat err=%v", err)
	}
	composeArgs, err := os.ReadFile(composeLog)
	if err != nil {
		t.Fatalf("read compose log: %v", err)
	}
	if !strings.Contains(string(composeArgs), "\ndown\n") {
		t.Fatalf("expected compose down, got:\n%s", composeArgs)
	}
	currentSeq, err := disk.CurrentSeq()
	if err != nil {
		t.Fatalf("CurrentSeq: %v", err)
	}
	if currentSeq != 0 {
		t.Fatalf("expected teardown to clear current release, got seq %d", currentSeq)
	}
	if _, ok := s.deployEngines["env-1"]; ok {
		t.Fatal("expected torn down deploy engine removed from server map")
	}
	if s.deployRetiring["env-1"] {
		t.Fatal("expected retiring marker cleared")
	}
}

func TestHandleTeardownDeploymentEnvironmentRejectsWorkspaceNode(t *testing.T) {
	validator, key := newWorkspaceCreateJWTValidator(t, "node-1")
	s := &Server{
		config: &config.Config{
			Role:   config.RoleWorkspace,
			NodeID: "node-1",
		},
		jwtValidator: validator,
	}
	req := httptest.NewRequest(http.MethodPost, "/deployment/environments/env-1/teardown", nil)
	req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, key, "node-1", ""))
	req.Header.Set("X-SAM-Node-Id", "node-1")
	rec := httptest.NewRecorder()

	s.handleTeardownDeploymentEnvironment(rec, req)

	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409, got %d: %s", rec.Code, rec.Body.String())
	}
}

// A missing engine is normal after a failed first apply or an agent restart.
// Docker, rather than the in-memory map, owns the authoritative inventory.
func TestHandleTeardownDeploymentEnvironmentWithoutEngine(t *testing.T) {
	for _, tc := range []struct {
		name     string
		output   string
		exitCode string
		status   int
	}{
		{"failed first apply with no containers", "", "0", http.StatusOK},
		{"compose project survives agent restart", "database-container", "0", http.StatusConflict},
		{"Docker inspection fails", "", "1", http.StatusInternalServerError},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			script := filepath.Join(dir, "docker")
			t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
			logPath := filepath.Join(dir, "args")
			if err := os.WriteFile(script, []byte("#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$DOCKER_ARGS\"\nprintf '%s' \"$CONTAINERS\"\nexit \"$DOCKER_EXIT\"\n"), 0755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("DOCKER_ARGS", logPath)
			t.Setenv("CONTAINERS", tc.output)
			t.Setenv("DOCKER_EXIT", tc.exitCode)
			validator, key := newWorkspaceCreateJWTValidator(t, "node-1")
			s := &Server{
				config:        &config.Config{Role: config.RoleDeployment, NodeID: "node-1", DeployComposeCmd: script + " compose", DeployBaseDir: filepath.Join(dir, "deploy")},
				jwtValidator:  validator,
				deployEngines: map[string]*deploy.Engine{},
			}
			mux := http.NewServeMux()
			s.setupRoutes(mux)
			req := httptest.NewRequest(http.MethodPost, "/deployment/environments/env-1/teardown", nil)
			req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, key, "node-1", ""))
			req.Header.Set("X-SAM-Node-Id", "node-1")
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != tc.status {
				t.Fatalf("expected %d, got %d: %s", tc.status, rec.Code, rec.Body.String())
			}
			args, err := os.ReadFile(logPath)
			if err != nil {
				t.Fatal(err)
			}
			if string(args) != "ps\n-aq\n--filter\nlabel=com.docker.compose.project=sam-env-env-1\n" {
				t.Fatalf("wrong project inventory command: %s", args)
			}
			if tc.status == http.StatusOK && !strings.Contains(rec.Body.String(), `"status":"torn_down"`) {
				t.Fatalf("missing absence proof: %s", rec.Body.String())
			}
		})
	}
}

func TestMissingEngineTeardownFencesHeartbeatApply(t *testing.T) {
	dir := t.TempDir()
	started := filepath.Join(dir, "inventory-started")
	release := filepath.Join(dir, "release-inventory")
	script := filepath.Join(dir, "docker")
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	body := "#!/bin/sh\ntouch \"$INVENTORY_STARTED\"\nwhile [ ! -f \"$INVENTORY_RELEASE\" ]; do sleep 0.01; done\n"
	if err := os.WriteFile(script, []byte(body), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("INVENTORY_STARTED", started)
	t.Setenv("INVENTORY_RELEASE", release)
	unblock := func() {
		if err := os.WriteFile(release, nil, 0600); err != nil {
			t.Error(err)
		}
	}
	defer unblock()
	validator, key := newWorkspaceCreateJWTValidator(t, "node-1")
	s := &Server{config: &config.Config{Role: config.RoleDeployment, NodeID: "node-1", DeployBaseDir: filepath.Join(dir, "deploy"), DeployComposeCmd: script}, jwtValidator: validator, deployEngines: map[string]*deploy.Engine{}}
	mux := http.NewServeMux()
	s.setupRoutes(mux)
	req := httptest.NewRequest(http.MethodPost, "/deployment/environments/env-1/teardown", nil)
	req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, key, "node-1", ""))
	req.Header.Set("X-SAM-Node-Id", "node-1")
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() { mux.ServeHTTP(rec, req); close(done) }()
	deadline := time.After(5 * time.Second)
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	waiting := true
	for waiting {
		select {
		case <-deadline:
			t.Fatal("inventory did not reach barrier")
		case <-ticker.C:
			if _, err := os.Stat(started); err == nil {
				waiting = false
			}
		}
	}
	// Enter the exact heartbeat engine-discovery path while inventory is suspended.
	engine := s.ensureDeployEngine("env-1")
	if engine == nil {
		t.Fatal("heartbeat could not find canonical engine")
	}
	if err := engine.FetchAndApply(t.Context(), 1); err == nil || err.Error() != "apply in progress" {
		t.Fatalf("late heartbeat was not fenced: %v", err)
	}
	unblock()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("teardown did not finish")
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("teardown failed: %d %s", rec.Code, rec.Body.String())
	}
}

func writeTeardownReconciliationState(t *testing.T, path string) *deploy.DiskState {
	t.Helper()
	disk, err := deploy.NewDiskState(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := disk.WriteRelease(&deploy.ReleaseState{Seq: 1}, "services: {}", ""); err != nil {
		t.Fatal(err)
	}
	if err := disk.SetCurrent(1); err != nil {
		t.Fatal(err)
	}
	return disk
}

type teardownBudgetTransport func(*http.Request) (*http.Response, error)

func (f teardownBudgetTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestTeardownPropagatesConfiguredBudgetToReconciliation(t *testing.T) {
	disk := writeTeardownReconciliationState(t, t.TempDir())
	requestCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var deadline time.Time
	var hasDeadline bool
	client := &http.Client{Transport: teardownBudgetTransport(func(r *http.Request) (*http.Response, error) {
		deadline, hasDeadline = r.Context().Deadline()
		cancel()
		return nil, r.Context().Err()
	})}
	engine := deploy.NewEngine(disk, nil, deploy.EngineConfig{EnvironmentID: "env-1", NodeID: "node-1", ControlPlaneURL: "http://control-plane.test", CallbackToken: "fixture-callback", HTTPClient: client})
	validator, key := newWorkspaceCreateJWTValidator(t, "node-1")
	// Verify the configured deadline at the actual transport boundary without
	// spending that budget or imposing any HTTP-start timing assumption.
	const budget = 31 * time.Second
	s := &Server{config: &config.Config{Role: config.RoleDeployment, NodeID: "node-1", DeployTeardownTimeout: budget}, callbackToken: "callback", jwtValidator: validator, deployEngines: map[string]*deploy.Engine{"env-1": engine}}
	before := time.Now()
	rec, done := startDeploymentTeardownRequestWithContext(requestCtx, s, signWorkspaceCreateNodeToken(t, key, "node-1", ""), "env-1", "node-1")
	<-done
	after := time.Now()
	if !hasDeadline || deadline.Before(before.Add(budget)) || deadline.After(after.Add(budget)) {
		t.Fatalf("reconciliation did not receive configured teardown deadline: present=%v deadline=%v", hasDeadline, deadline)
	}
	if rec.Code == http.StatusOK {
		t.Fatal("acknowledged teardown despite failed reconciliation")
	}
}

func TestMissingEngineTeardownBoundsControlPlaneReconciliation(t *testing.T) {
	dir := t.TempDir()
	writeTeardownReconciliationState(t, filepath.Join(dir, "deploy", "env-1"))
	var calls atomic.Int32
	entered := make(chan struct{})
	release := make(chan struct{})
	controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(entered)
		}
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer controlPlane.Close()
	defer close(release)
	script := filepath.Join(dir, "docker")
	if err := os.WriteFile(script, []byte("#!/bin/sh\nexit 0\n"), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	validator, key := newWorkspaceCreateJWTValidator(t, "node-1")
	s := &Server{config: &config.Config{Role: config.RoleDeployment, NodeID: "node-1", DeployBaseDir: filepath.Join(dir, "deploy"), DeployComposeCmd: script, ControlPlaneURL: controlPlane.URL}, callbackToken: "callback", jwtValidator: validator, deployEngines: map[string]*deploy.Engine{}}
	// Own the cancellation boundary: the 50ms wall-clock window could expire
	// before the HTTP server observed any request on a loaded CI runner.
	requestCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rec, done := startDeploymentTeardownRequestWithContext(requestCtx, s, signWorkspaceCreateNodeToken(t, key, "node-1", ""), "env-1", "node-1")
	select {
	case <-entered:
	case <-done:
		t.Fatal("teardown returned before reaching the blocked control-plane request")
	case <-time.After(time.Second):
		t.Fatal("teardown did not reach the control-plane request")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("teardown ran discovery outside its request budget")
	}
	if calls.Load() != 1 {
		t.Fatalf("expected only bounded teardown fetch, got %d", calls.Load())
	}
	if rec.Code == http.StatusOK {
		t.Fatal("acknowledged teardown despite request cancellation")
	}
}

func TestHandleTeardownReportsBusyLifecycle(t *testing.T) {
	dir := t.TempDir()
	entered, release := make(chan struct{}), make(chan struct{})
	controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/deployment-release-events") {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		close(entered)
		<-release
		http.Error(w, "fixture payload refused", http.StatusConflict)
	}))
	defer controlPlane.Close()
	defer close(release)
	disk, err := deploy.NewDiskState(filepath.Join(dir, "state"))
	if err != nil {
		t.Fatal(err)
	}
	engine := deploy.NewEngine(disk, nil, deploy.EngineConfig{EnvironmentID: "env-1", NodeID: "node-1", ControlPlaneURL: controlPlane.URL, HTTPClient: controlPlane.Client()})
	fetchDone := make(chan error, 1)
	go func() { fetchDone <- engine.FetchAndApply(t.Context(), 1) }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("fetch did not start")
	}
	validator, key := newWorkspaceCreateJWTValidator(t, "node-1")
	s := &Server{config: &config.Config{Role: config.RoleDeployment, NodeID: "node-1"}, jwtValidator: validator, deployEngines: map[string]*deploy.Engine{"env-1": engine}}
	rec, done := startDeploymentTeardownRequest(s, signWorkspaceCreateNodeToken(t, key, "node-1", ""), "env-1", "node-1")
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("busy teardown did not return promptly")
	}
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected lifecycle busy 409, got %d: %s", rec.Code, rec.Body.String())
	}
}

// startDeploymentTeardownRequest exercises the authenticated route asynchronously
// so deadline and busy-lifecycle tests can assert bounded completion.
func startDeploymentTeardownRequest(s *Server, nodeToken, environmentID, nodeID string) (*httptest.ResponseRecorder, <-chan struct{}) {
	return startDeploymentTeardownRequestWithContext(context.Background(), s, nodeToken, environmentID, nodeID)
}

func startDeploymentTeardownRequestWithContext(ctx context.Context, s *Server, nodeToken, environmentID, nodeID string) (*httptest.ResponseRecorder, <-chan struct{}) {
	mux := http.NewServeMux()
	s.setupRoutes(mux)
	request := httptest.NewRequest(http.MethodPost, "/deployment/environments/"+environmentID+"/teardown", nil).WithContext(ctx)
	request.Header.Set("Authorization", "Bearer "+nodeToken)
	request.Header.Set("X-SAM-Node-Id", nodeID)
	response := httptest.NewRecorder()
	finished := make(chan struct{})
	go func() {
		mux.ServeHTTP(response, request)
		close(finished)
	}()
	return response, finished
}

func TestHeartbeatRetirementCoalescesHTTPTeardown(t *testing.T) {
	h := newDeploymentHeartbeatHarness(t, func(resp *heartbeatResponse) {
		resp.Deployment.RetireEnvironments = []deploymentEnvironmentResponse{{EnvironmentID: "env-a"}}
	})
	dir := t.TempDir()
	started, release := filepath.Join(dir, "started"), filepath.Join(dir, "release")
	t.Setenv("COALESCED_INVENTORY_STARTED", started)
	t.Setenv("COALESCED_INVENTORY_RELEASE", release)
	body := `#!/bin/sh
printf '%s\n' "$*" >> "$COMPOSE_LOG"
if [ "$1" = ps ]; then
  touch "$COALESCED_INVENTORY_STARTED"
  while [ ! -f "$COALESCED_INVENTORY_RELEASE" ]; do sleep 0.01; done
fi
`
	if err := os.WriteFile(h.server.config.DeployComposeCmd, []byte(body), 0755); err != nil {
		t.Fatal(err)
	}
	unblock := func() {
		if err := os.WriteFile(release, nil, 0600); err != nil {
			t.Error(err)
		}
	}
	defer unblock()
	validator, key := newWorkspaceCreateJWTValidator(t, "node-deploy")
	h.server.jwtValidator = validator
	h.server.sendNodeHeartbeat()
	waitForFile(t, started)
	engine := h.server.deploymentEnginesSnapshot()["env-a"]
	if engine == nil {
		t.Fatal("retirement did not hold canonical engine")
	}
	rec, done := startDeploymentTeardownRequest(h.server, signWorkspaceCreateNodeToken(t, key, "node-deploy", ""), "env-a", "node-deploy")
	select {
	case <-done:
		t.Fatalf("HTTP stop did not join retirement: %d %s", rec.Code, rec.Body.String())
	case <-time.After(50 * time.Millisecond):
	}
	// Joining retirement obeys the joining caller's deadline without cancelling
	// the background owner or claiming successful absence proof.
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancel()
	if err := engine.Teardown(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("unbounded or false joined result: %v", err)
	}
	unblock()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("joined HTTP teardown did not finish")
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("retirement made HTTP stop fail: %d %s", rec.Code, rec.Body.String())
	}
	commands, err := os.ReadFile(h.composeLog)
	if err != nil || strings.Count(string(commands), "ps -aq") != 1 {
		t.Fatalf("teardown owners ran separately: %s %v", commands, err)
	}
}
