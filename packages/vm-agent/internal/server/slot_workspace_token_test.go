package server

import (
	"context"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
)

// These tests boot the agent the way the machine service starts a slot (internal/machine/slots.go
// environment): CALLBACK_TOKEN is the slot secret, the broker is the node control plane, and the
// broker socket marks the slot. They run the real start-up order (New, which runs
// initializeBootWorkspace, then BootstrapWorkspace, which runs UpdateAfterBootstrap), because the
// bug lived in the order of two writes in that sequence.

const (
	slotTestNode      = "node-slot"
	slotTestWorkspace = "ws-slot"
	slotTestSecret    = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0"
	slotTestCgen      = "cgen-1"
)

// slotWorkspaceToken mints a workspace token with the production claim set, including the callback
// generation approved commands check. The agent never verifies signatures.
func slotWorkspaceToken(t *testing.T, issuedAt time.Time, lifetime time.Duration) string {
	t.Helper()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"workspace": slotTestWorkspace,
		"type":      "callback",
		"scope":     "workspace",
		"sub":       slotTestWorkspace,
		"aud":       "workspace-callback",
		"iat":       issuedAt.Unix(),
		"exp":       issuedAt.Add(lifetime).Unix(),
		"cgen":      slotTestCgen,
	}).SignedString([]byte("test-signing-key"))
	if err != nil {
		t.Fatal(err)
	}
	return token
}

// slotFakeBroker plays the machine broker (internal/machine/broker.go) at /slots/<workspace>: it
// accepts the slot secret for node error reports, and forwards renewals, which carry the workspace
// token in Authorization and the slot secret as the body's node token.
type slotFakeBroker struct {
	t        *testing.T
	mu       sync.Mutex
	errors   []string // raw bodies of node error reports
	renewals []renewalRequest
	renewTo  string
	server   *httptest.Server
}

func newSlotFakeBroker(t *testing.T) *slotFakeBroker {
	b := &slotFakeBroker{t: t}
	b.server = httptest.NewServer(http.HandlerFunc(b.serve))
	t.Cleanup(b.server.Close)
	return b
}

func (b *slotFakeBroker) url() string { return b.server.URL + "/slots/" + slotTestWorkspace }

func (b *slotFakeBroker) serve(w http.ResponseWriter, r *http.Request) {
	bearer := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	path := strings.TrimPrefix(r.URL.Path, "/slots/"+slotTestWorkspace)
	body, _ := io.ReadAll(r.Body)
	b.mu.Lock()
	defer b.mu.Unlock()
	switch {
	case r.Method == http.MethodPost && path == "/api/nodes/"+slotTestNode+"/errors":
		if bearer != slotTestSecret {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		b.errors = append(b.errors, string(body))
		writeRenewalJSON(w, http.StatusOK, `{"accepted":1}`)
	case r.Method == http.MethodPost && path == "/api/workspaces/"+slotTestWorkspace+"/callback-token/renew":
		var req struct {
			NodeID    string `json:"nodeId"`
			NodeToken string `json:"nodeToken"`
		}
		_ = json.Unmarshal(body, &req)
		b.renewals = append(b.renewals, renewalRequest{workspaceID: slotTestWorkspace, workspaceToken: bearer, nodeID: req.NodeID, nodeToken: req.NodeToken})
		if req.NodeToken != slotTestSecret || bearer == slotTestSecret || b.renewTo == "" {
			writeRenewalJSON(w, http.StatusUnauthorized, `{"error":"UNAUTHORIZED","message":"Invalid callback token"}`)
			return
		}
		writeRenewalJSON(w, http.StatusOK, `{"renewed":true,"token":"`+b.renewTo+`","expiresAt":"2030-01-01T00:00:00.000Z"}`)
	default:
		w.WriteHeader(http.StatusForbidden)
	}
}

func (b *slotFakeBroker) errorReports() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.errors...)
}

func (b *slotFakeBroker) renewalRequests() []renewalRequest {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]renewalRequest(nil), b.renewals...)
}

type slotBoot struct {
	cfg    *config.Config
	key    *rsa.PrivateKey
	broker *slotFakeBroker
}

// newSlotBoot prepares a slot's configuration as the machine service sets it. machineSlot false
// with a workspace token as the start-up value is an Instant container instead.
func newSlotBoot(t *testing.T, machineSlot bool, startupToken string) *slotBoot {
	t.Helper()
	key, jwksURL := startWorkspaceCreateJWKSServer(t)
	broker := newSlotFakeBroker(t)
	dir := t.TempDir()
	cfg := &config.Config{
		Role:                     config.RoleStandalone,
		MachineSlot:              machineSlot,
		NodeID:                   slotTestNode,
		WorkspaceID:              slotTestWorkspace,
		Repository:               "owner/repo",
		Branch:                   "main",
		ControlPlaneURL:          broker.server.URL, // answers every workspace callback 403, so background work ends at once
		NodeControlPlaneURL:      broker.url(),
		CallbackToken:            startupToken,
		ResumeSessionsOnStart:    machineSlot,
		JWKSEndpoint:             jwksURL,
		JWTIssuer:                "test-issuer",
		JWTAudience:              "test-audience",
		CookieName:               "vm_session",
		SessionTTL:               time.Hour,
		SessionCleanupInterval:   time.Hour,
		SessionMaxCount:          10,
		WorkspaceDir:             filepath.Join(dir, "work"),
		PersistenceDBPath:        filepath.Join(dir, "state.db"),
		ErrorReportDBPath:        filepath.Join(dir, "errors.db"),
		ErrorReportSpoolDir:      filepath.Join(dir, "error-spool"),
		EventStoreDBPath:         filepath.Join(dir, "events.db"),
		MetricsDBPath:            filepath.Join(dir, "metrics.db"),
		MetricsInterval:          time.Hour,
		HTTPCallbackTimeout:      5 * time.Second,
		WorkspaceBuildQueueDepth: 1,

		WorkspaceCallbackTokenRefreshRatio:        config.DefaultWorkspaceCallbackTokenRefreshRatio,
		WorkspaceCallbackTokenRenewalTimeout:      5 * time.Second,
		WorkspaceCallbackTokenRenewalRetryInitial: time.Minute,
		WorkspaceCallbackTokenRenewalRetryMax:     30 * time.Minute,
	}
	return &slotBoot{cfg: cfg, key: key, broker: broker}
}

// persist writes what the slot's last run left on disk, encrypted with the start-up value as the
// running agent does (server_persistence.go). meta nil leaves no record at all.
func (b *slotBoot) persist(t *testing.T, meta *persistence.WorkspaceMetadata) {
	t.Helper()
	if meta == nil {
		return
	}
	store, err := persistence.Open(b.cfg.PersistenceDBPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	if err := store.SetCallbackTokenEncryptionSecret(b.cfg.CallbackToken); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertWorkspaceMetadata(*meta); err != nil {
		t.Fatal(err)
	}
}

// start runs the agent's start-up sequence in production order. Bootstrap itself has nothing to do
// in a slot (no BOOTSTRAP_TOKEN, bootstrap.Run returns at once); it is stubbed so the test does not
// need a repository.
func (b *slotBoot) start(t *testing.T) *Server {
	t.Helper()
	previous := runBootstrap
	runBootstrap = func(context.Context, *config.Config, *bootlog.Reporter) error { return nil }
	t.Cleanup(func() { runBootstrap = previous })

	srv, err := New(b.cfg)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() {
		if srv.resourceMonitor != nil {
			_ = srv.resourceMonitor.Close()
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = srv.Stop(ctx)
	})
	if err := srv.BootstrapWorkspace(context.Background(), b.cfg, nil); err != nil {
		t.Fatalf("BootstrapWorkspace: %v", err)
	}
	return srv
}

// flushErrorReports delivers queued machine errors to the fake broker, as the reporter's loop would.
func flushErrorReports(srv *Server) { srv.errorReporter.Shutdown() }

// workspaceTokenReaders is every reader that needs the slot's workspace token, by name. Each reads it
// exactly as production does.
func workspaceTokenReaders(t *testing.T, srv *Server) map[string]string {
	t.Helper()
	runtime, _ := srv.getWorkspaceRuntime(slotTestWorkspace)
	session := agentsessions.Session{ID: "sess-1"}
	gitToken := ""
	if _, token, err := srv.gitTokenRequestCredentials(slotTestWorkspace, ""); err == nil {
		gitToken = token
	}
	evictionToken := ""
	if input, err := srv.evictionSessionSnapshotInput(slotTestWorkspace); err == nil {
		evictionToken = input.callbackToken
	}
	renewalToken := ""
	for _, candidate := range srv.dueWorkspaceCallbackTokenRenewals(time.Now().Add(1000 * time.Hour)) {
		if candidate.workspaceID == slotTestWorkspace {
			renewalToken = candidate.token
		}
	}
	return map[string]string{
		"workspace callbacks (messages, activity, tasks, snapshots)": srv.callbackTokenForWorkspace(slotTestWorkspace),
		"session host (agent key, settings, AI proxy key)":           srv.sessionHostGatewayConfig(slotTestWorkspace, session.ID, session, runtime).CallbackToken,
		"approved commands": srv.approvedCommandToken(slotTestWorkspace),
		"git token":         gitToken,
		"eviction snapshot": evictionToken,
		"token renewal":     renewalToken,
		"\x00default":       srv.acpConfig.CallbackToken,
	}
}

// startChat gives the workspace a running agent session with a chat, which the eviction reader needs.
func startChat(t *testing.T, srv *Server) {
	t.Helper()
	if _, _, err := srv.agentSessions.CreateRouted(slotTestWorkspace, "sess-1", "chat", "", "project-1", "chat-1"); err != nil {
		t.Fatal(err)
	}
	srv.workspaceMu.Lock()
	srv.workspaces[slotTestWorkspace].ChatSessionID = "chat-1"
	srv.workspaceMu.Unlock()
}

func assertEveryReader(t *testing.T, readers map[string]string, want string) {
	t.Helper()
	// The gateway default is only a fallback that sessionHostGatewayConfig overrides with the
	// workspace's own token; in a slot it must hold nothing at all.
	if srvDefault := readers["\x00default"]; srvDefault == slotTestSecret {
		t.Errorf("the session host default is the slot secret")
	}
	delete(readers, "\x00default")
	for reader, got := range readers {
		if got == slotTestSecret {
			t.Errorf("%s uses the slot secret as a workspace token", reader)
			continue
		}
		if got != want {
			t.Errorf("%s: got a token of length %d, want length %d", reader, len(got), len(want))
		}
	}
}

// A restarted slot keeps the token its last run persisted, and every reader uses it. Before the
// fix, UpdateAfterBootstrap replaced it with the slot secret right after the message reporters
// had copied it, so replies still reached SAM while every other callback failed.
func TestMachineSlotRestartKeepsItsWorkspaceTokenForEveryReader(t *testing.T) {
	persisted := slotWorkspaceToken(t, time.Now().Add(-time.Hour), 2*time.Hour)
	boot := newSlotBoot(t, true, slotTestSecret)
	boot.persist(t, &persistence.WorkspaceMetadata{WorkspaceID: slotTestWorkspace, Repository: "owner/repo", CallbackToken: persisted})

	srv := boot.start(t)
	startChat(t, srv)
	assertEveryReader(t, workspaceTokenReaders(t, srv), persisted)

	flushErrorReports(srv)
	if reports := boot.broker.errorReports(); len(reports) != 0 {
		t.Fatalf("a slot that has its token reported %d machine errors: %v", len(reports), reports)
	}
}

// Renewal after a restart presents the workspace token, and the slot secret only as the node
// token the broker swaps for the machine's own. Before the fix it presented the slot secret, was
// refused, and latched the refusal, so the persisted token was never renewed.
func TestMachineSlotRenewsItsWorkspaceTokenAfterARestart(t *testing.T) {
	persisted := slotWorkspaceToken(t, time.Now().Add(-90*time.Minute), 2*time.Hour)
	renewed := slotWorkspaceToken(t, time.Now(), 2*time.Hour)
	boot := newSlotBoot(t, true, slotTestSecret)
	boot.persist(t, &persistence.WorkspaceMetadata{WorkspaceID: slotTestWorkspace, Repository: "owner/repo", CallbackToken: persisted})
	boot.broker.renewTo = renewed

	srv := boot.start(t)
	srv.renewDueWorkspaceCallbackTokensOnce()

	requests := boot.broker.renewalRequests()
	if len(requests) != 1 {
		t.Fatalf("renewal requests = %d, want 1", len(requests))
	}
	if requests[0].workspaceToken != persisted || requests[0].nodeToken != slotTestSecret || requests[0].nodeID != slotTestNode {
		t.Fatalf("renewal presented workspace token of length %d and node token of length %d; want the persisted token and the slot secret",
			len(requests[0].workspaceToken), len(requests[0].nodeToken))
	}
	if got := srv.callbackTokenForWorkspace(slotTestWorkspace); got != renewed {
		t.Fatalf("renewed token not adopted (got length %d)", len(got))
	}
}

// A slot with no workspace token of its own (its record lost the token, or there is no record)
// refuses every reader, reports each reader once with the condition and no secret, and recovers
// when SAM restarts or rebuilds the workspace with a new token.
func TestMachineSlotWithoutAWorkspaceTokenRefusesThenRecoversOnRebuild(t *testing.T) {
	for _, tc := range []struct {
		name string
		meta *persistence.WorkspaceMetadata
	}{
		{"record without a token", &persistence.WorkspaceMetadata{WorkspaceID: slotTestWorkspace, Repository: "owner/repo"}},
		{"no record", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The rebuild below provisions in the background; its clone fails at once instead of
			// reaching the network.
			originalGit := runStandaloneGitCommand
			runStandaloneGitCommand = func(context.Context, string, []string, ...string) (string, error) {
				return "", errors.New("no network in this test")
			}
			t.Cleanup(func() { runStandaloneGitCommand = originalGit })

			boot := newSlotBoot(t, true, slotTestSecret)
			boot.persist(t, tc.meta)
			srv := boot.start(t)
			startChat(t, srv)

			assertEveryReader(t, workspaceTokenReaders(t, srv), "")
			workspaceTokenReaders(t, srv) // a second pass must not report again

			delivered := slotWorkspaceToken(t, time.Now(), 2*time.Hour)
			rec := postSlotRebuild(t, srv, boot.key, delivered)
			if rec.Code != http.StatusAccepted {
				t.Fatalf("rebuild: %d %s", rec.Code, rec.Body.String())
			}
			// The rebuild provisions in the background; let it finish so it cannot outlive the test.
			waitForSlotProvisioning(t, srv)
			assertEveryReader(t, workspaceTokenReaders(t, srv), delivered)

			flushErrorReports(srv)
			reports := boot.broker.errorReports()
			readers := map[string]int{}
			for _, report := range reports {
				if strings.Contains(report, slotTestSecret) {
					t.Fatalf("a machine error carries the slot secret")
				}
				if !strings.Contains(report, "slot_workspace_token_missing") || !strings.Contains(report, slotTestWorkspace) {
					continue
				}
				for _, reader := range []string{tokenReaderWorkspaceCallbacks, tokenReaderApprovedCommands, tokenReaderEviction} {
					if strings.Contains(report, `"reader":"`+reader+`"`) {
						readers[reader]++
					}
				}
			}
			// Approved commands find the workspace's runtime and stop there without reaching the
			// start-up value, so they have nothing to report; every reader that did reach it reports
			// exactly once.
			want := map[string]int{tokenReaderWorkspaceCallbacks: 1, tokenReaderEviction: 1}
			for _, reader := range []string{tokenReaderWorkspaceCallbacks, tokenReaderApprovedCommands, tokenReaderEviction} {
				if readers[reader] != want[reader] {
					t.Errorf("reader %s reported %d times, want %d (reports: %v)", reader, readers[reader], want[reader], reports)
				}
			}
		})
	}
}

// A fresh slot has no token until SAM's create call brings one. Starting must not report the
// missing token, and the token the create call delivers reaches every reader.
func TestMachineSlotFreshStartTakesTheTokenFromCreate(t *testing.T) {
	boot := newSlotBoot(t, true, slotTestSecret)
	srv := boot.start(t)

	created := slotWorkspaceToken(t, time.Now(), 2*time.Hour)
	srv.upsertWorkspaceRuntime(slotTestWorkspace, "owner/repo", "main", "running", created)
	startChat(t, srv)
	assertEveryReader(t, workspaceTokenReaders(t, srv), created)

	flushErrorReports(srv)
	if reports := boot.broker.errorReports(); len(reports) != 0 {
		t.Fatalf("a fresh slot reported %d machine errors: %v", len(reports), reports)
	}
}

// Instant containers run in standalone mode too, with their own workspace token as the start-up
// value. Nothing changes for them.
func TestInstantContainerStillUsesItsStartupWorkspaceToken(t *testing.T) {
	own := slotWorkspaceToken(t, time.Now(), 2*time.Hour)
	boot := newSlotBoot(t, false, own)
	srv := boot.start(t)
	startChat(t, srv)
	assertEveryReader(t, workspaceTokenReaders(t, srv), own)
}

// Rented VMs: the start-up value is the node token, and the existing fallback is unchanged.
func TestRentedVMKeepsTheStartupFallback(t *testing.T) {
	srv := &Server{config: &config.Config{Role: config.RoleWorkspace, CallbackToken: "node-token"}, workspaces: map[string]*WorkspaceRuntime{}}
	if got := srv.callbackTokenForWorkspace("ws-any"); got != "node-token" {
		t.Fatalf("rented VM fallback = %q, want the node token", got)
	}
	if got := bootWorkspaceStartupToken(srv.config); got != "node-token" {
		t.Fatalf("rented VM session-host default = %q, want the node token", got)
	}
}

func postSlotRebuild(t *testing.T, srv *Server, key *rsa.PrivateKey, callbackToken string) *httptest.ResponseRecorder {
	t.Helper()
	body := `{"evictionGeneration":"` + restartTestGeneration + `","expectedEvictionGeneration":"","callbackToken":"` + callbackToken + `"}`
	req := httptest.NewRequest(http.MethodPost, "/workspaces/"+slotTestWorkspace+"/rebuild", strings.NewReader(body))
	req.SetPathValue("workspaceId", slotTestWorkspace)
	req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, key, slotTestNode, slotTestWorkspace))
	req.Header.Set("X-SAM-Node-Id", slotTestNode)
	req.Header.Set("X-SAM-Workspace-Id", slotTestWorkspace)
	rec := httptest.NewRecorder()
	srv.handleRebuildWorkspace(rec, req)
	return rec
}

// waitForSlotProvisioning waits for the rebuild's background provisioning to end, so it cannot
// outlive the test.
func waitForSlotProvisioning(t *testing.T, srv *Server) {
	t.Helper()
	start := time.Now()
	for time.Since(start) < 60*time.Second {
		srv.workspaceMu.RLock()
		runtime := srv.workspaces[slotTestWorkspace]
		active := runtime != nil && runtime.ProvisioningActive
		srv.workspaceMu.RUnlock()
		if !active {
			t.Logf("provisioning ended after %s", time.Since(start))
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("the rebuild's provisioning did not end")
}
