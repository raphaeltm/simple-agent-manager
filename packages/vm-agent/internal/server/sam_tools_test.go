package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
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
	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/netns"
	"github.com/workspace/vm-agent/internal/persistence"
	"github.com/workspace/vm-agent/internal/samtools"
)

// samToolsListener is a chat whose SAM tools listener the session host really opened, through
// the production start path, with a control plane behind it that counts what reaches it. Whatever
// reaches the listener acts as the chat.
type samToolsListener struct {
	host     *acp.SessionHost
	hits     atomic.Int32
	lastAuth atomic.Pointer[string]
	samURL   string
}

func (l *samToolsListener) port() int { return l.host.SamToolsProxyPort() }

func (l *samToolsListener) url() string {
	return fmt.Sprintf("http://127.0.0.1:%d%s", l.port(), samtools.Path)
}

// startChatWithSamToolsListener starts a chat of workspaceID on s the way a devcontainer chat
// starts on a rented VM, and registers its session host where the relays look. The agent is the
// local ACP fixture process and the "container" is this test process: creating a network namespace
// needs root, so the listener opens on loopback (the namespace listener is covered by
// internal/samtools/netns_linux_test.go).
func startChatWithSamToolsListener(t *testing.T, s *Server, workspaceID, sessionID string) *samToolsListener {
	t.Helper()
	l := newSamToolsFixtureChat(t, workspaceID, sessionID, providerLimitFixtureLauncher{json.RawMessage(`"success"`)}, 0)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	l.host.SelectAgent(ctx, "claude-code")
	if l.host.Status() != acp.HostReady {
		t.Fatalf("fixture agent did not start: %s", l.host.Status())
	}
	if l.port() == 0 {
		t.Fatal("the chat's start opened no SAM tools listener")
	}
	registerSessionHost(s, workspaceID, sessionID, l.host)
	return l
}

func registerSessionHost(s *Server, workspaceID, sessionID string, host *acp.SessionHost) {
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	if s.sessionHosts == nil {
		s.sessionHosts = map[string]*acp.SessionHost{}
	}
	s.sessionHosts[workspaceID+":"+sessionID] = host
}

// newSamToolsFixtureChat builds the chat's session host with the given agent launcher and does not
// start it.
func newSamToolsFixtureChat(t *testing.T, workspaceID, sessionID string, launcher acp.ProcessLauncher, newSessionTimeoutMs int) *samToolsListener {
	t.Helper()
	l := &samToolsListener{}
	sam := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		l.hits.Add(1)
		auth := r.Header.Get("Authorization")
		l.lastAuth.Store(&auth)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	t.Cleanup(sam.Close)
	l.samURL = sam.URL + "/mcp"
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/agent-key") {
			_ = json.NewEncoder(w).Encode(map[string]any{"apiKey": "test-only", "credentialKind": "api-key", "credentialSource": "user", "credentialProvider": "anthropic", "providerMode": "direct"})
			return
		}
		_, _ = io.WriteString(w, `{}`)
	}))
	t.Cleanup(control.Close)
	bin := t.TempDir()
	installACPAdapterFixtureShims(t, bin)
	// Startup config writes into the container go through docker; answer them without a container.
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte("#!/bin/sh\ncase \" $* \" in *\" printenv HOME \"*) printf '/home/testuser\\n' ;; esac\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	host := acp.NewSessionHost(acp.SessionHostConfig{GatewayConfig: acp.GatewayConfig{
		WorkspaceID:         workspaceID,
		SessionID:           sessionID,
		ControlPlaneURL:     control.URL,
		CallbackToken:       "test-token",
		NodeID:              "node-123",
		ProcessLauncher:     launcher,
		NewSessionTimeoutMs: newSessionTimeoutMs,
		ContainerWorkDir:    bin,
		ContainerResolver:   func() (string, error) { return "container-1", nil },
		SettingsResolved:    true,
		SamTools: acp.SamToolsConfig{
			Enabled: true,
			Proxy: samtools.Config{
				Transport: sam.Client().Transport,
				Listen:    func(string, int) (net.Listener, error) { return net.Listen("tcp", "127.0.0.1:0") },
			},
			Inspector:       func(context.Context, string) (int, error) { return os.Getpid(), nil },
			InspectTimeout:  5 * time.Second,
			HostNamespaceID: "fixture-host-namespace",
		},
	}})
	t.Cleanup(host.Stop)
	host.SetMcpServers([]acp.McpServerEntry{{Name: acp.SamMcpServerName, URL: sam.URL + "/mcp", Token: "fixture-sam-token"}})
	l.host = host
	return l
}

func (h *relayHarness) localForwardRequest(port int, path string) *http.Request {
	h.t.Helper()
	token := h.sign(auth.Claims{
		RegisteredClaims: jwt.RegisteredClaims{Subject: "user-1", Audience: jwt.ClaimStrings{"local-forward"}},
		Workspace:        relayTestWorkspaceID,
		Node:             "node-123",
		Type:             "local-forward",
		UserID:           "user-1",
		RemotePort:       port,
		Mode:             "http",
		LocalAuthority:   fmt.Sprintf("127.0.0.1:%d", port),
	})
	req, err := http.NewRequest(http.MethodPost,
		fmt.Sprintf("%s/workspaces/%s/local-forward/%d%s", h.agentURL, relayTestWorkspaceID, port, path), strings.NewReader(`{}`))
	if err != nil {
		h.t.Fatal(err)
	}
	req.Header.Set("X-SAM-VM-Forward-Token", token)
	return req
}

// Attack: a workspace port URL, an expose_port link or a local forward aimed at a chat's SAM tools
// listener would let anyone holding that link call SAM tools as the chat. Both relay paths must
// refuse the port by identity, before anything reaches the listener.
func TestRelaysRefuseAChatsSamToolsListener(t *testing.T) {
	h := newRelayHarness(t)
	listener := startChatWithSamToolsListener(t, h.server, relayTestWorkspaceID, "chat-1")

	for _, tc := range []struct {
		name string
		req  *http.Request
	}{
		{"workspace port URL", h.apiPortRequest(listener.port(), samtools.Path, "", true)},
		{"local forward", h.localForwardRequest(listener.port(), samtools.Path)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status, body := doRelayRequest(t, tc.req)
			if status != http.StatusForbidden || !strings.Contains(body, "reserved for the SAM workspace agent") {
				t.Fatalf("status = %d body = %q, want 403 reserved-port", status, body)
			}
		})
	}
	if n := listener.hits.Load(); n != 0 {
		t.Fatalf("refused relays reached SAM %d times", n)
	}
	// Liveness: the listener itself works for a caller inside the container.
	res, err := http.Post(listener.url(), "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK || listener.hits.Load() != 1 {
		t.Fatalf("direct call status %d, hits %d", res.StatusCode, listener.hits.Load())
	}
}

// Controls: an ordinary dev-server port of the same workspace is still relayed while a chat has a
// listener, and another workspace's listener counts as a listener only for that workspace.
func TestRelaysStillServeOrdinaryPortsWhileAChatHasASamToolsListener(t *testing.T) {
	h := newRelayHarness(t)
	devServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "dev server ok")
	}))
	defer devServer.Close()
	devPort := devServer.Listener.Addr().(*net.TCPAddr).Port
	const otherWorkspace = "01KR1000000000000000000099"
	startChatWithSamToolsListener(t, h.server, relayTestWorkspaceID, "chat-1")
	other := startChatWithSamToolsListener(t, h.server, otherWorkspace, "chat-2")

	if status, body := doRelayRequest(t, h.apiPortRequest(devPort, "/app", "", true)); status != http.StatusOK || body != "dev server ok" {
		t.Fatalf("port URL: status = %d body = %q", status, body)
	}
	if status, body := doRelayRequest(t, h.localForwardRequest(devPort, "/app")); status != http.StatusOK || body != "dev server ok" {
		t.Fatalf("local forward: status = %d body = %q", status, body)
	}
	if h.server.isSamToolsProxyPort(relayTestWorkspaceID, other.port()) {
		t.Fatal("another workspace's listener port is refused in this workspace")
	}
	if !h.server.isSamToolsProxyPort(otherWorkspace, other.port()) {
		t.Fatal("a workspace's own listener port is not recognised")
	}
}

// A proxied agent holds no SAM token, so a renewal needs no restart and the previous token's
// lifetime is not a hard stop for it, even while it stays busy past that lifetime. The busy
// non-proxied control is TestSamMcpTokenRenewal_WaitsForIdleAndRecordsANeverIdleSessionOnce.
func TestSamMcpTokenRenewal_ProxiedAgentIsNeverRestartedOrReported(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	h.host = &fakeRenewalHost{outcome: acp.IdleCredentialRestartBusy, running: true, proxied: true}
	previousExpiry := mcpRenewalEpoch.Add(time.Hour)
	h.cp.answer(renewedReply("mcp-b", previousExpiry), notDueReply(previousExpiry.Add(18*time.Hour), 3600))

	h.pass(0)
	if got := h.installedToken(); got != "mcp-b" {
		t.Fatalf("installed token = %q, want the renewed one", got)
	}
	if h.host.restartCount() != 0 || h.state().restartPending {
		t.Fatalf("restarts = %d, pending = %v; a proxied agent needs neither", h.host.restartCount(), h.state().restartPending)
	}
	h.pass(2 * time.Hour) // past the previous token's lifetime, agent still busy
	if h.host.restartCount() != 0 || h.state().reported {
		t.Fatalf("restarts = %d, reported = %v after the lifetime passed", h.host.restartCount(), h.state().reported)
	}
}

func TestSamToolsConfigFollowsTheRuntimeAndTheSwitches(t *testing.T) {
	for _, tc := range []struct {
		name   string
		cfg    config.Config
		want   bool
		wantAI bool
	}{
		{"rented VM", config.Config{SamToolsProxyEnabled: true, SamAIProxyLocalEnabled: true}, true, true},
		{"SAM tools switched off", config.Config{SamAIProxyLocalEnabled: true}, false, true},
		{"AI route switched off", config.Config{SamToolsProxyEnabled: true}, true, false},
		// The AI setting is the operator's choice alone: each start finds out that it has no
		// devcontainer (acp.prepareAIRoute) and records that, not the switch, as its reason.
		{"standalone (Instant, own machine)", config.Config{SamToolsProxyEnabled: true, SamAIProxyLocalEnabled: true, Role: config.RoleStandalone}, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := samToolsConfig(&tc.cfg)
			if got.Enabled != tc.want || got.AIRoute != tc.wantAI {
				t.Fatalf("Enabled = %v, AIRoute = %v, want %v, %v", got.Enabled, got.AIRoute, tc.want, tc.wantAI)
			}
			if got.Proxy.Transport == nil || got.Inspector == nil {
				t.Fatal("proxy transport or container inspector missing")
			}
		})
	}
}

// Only a standalone agent whose machine service offers the route asks it for one; every other agent
// keeps its starts as they were. The route it asks presents the slot's secret to the broker.
func TestSamToolsConfigAsksTheMachineServiceOnlyWhenItOffersTheRoute(t *testing.T) {
	var auth, path string
	broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth, path = r.Header.Get("Authorization"), r.URL.Path
		_, _ = w.Write([]byte(`{"url":"http://127.0.0.1:1/ai/v1","key":"fixture-chat-key"}`))
	}))
	defer broker.Close()
	for _, tc := range []struct {
		name string
		cfg  config.Config
		want bool
	}{
		{"own machine offering the route", config.Config{Role: config.RoleStandalone, SlotAIRoute: true}, true},
		{"standalone without the offer (Instant)", config.Config{Role: config.RoleStandalone}, false},
		{"rented VM with the variable set", config.Config{SlotAIRoute: true}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.cfg.NodeControlPlaneURL, tc.cfg.CallbackToken, tc.cfg.SlotAIRouteTimeout = broker.URL+"/slots/ws-1", "fixture-slot-secret", time.Second
			got := samToolsConfig(&tc.cfg).MachineAIRoute
			if (got != nil) != tc.want {
				t.Fatalf("MachineAIRoute set = %v, want %v", got != nil, tc.want)
			}
			if got == nil {
				return
			}
			grant, err := got(context.Background(), samtools.MachineRouteRequest{SessionID: "chat-1", Use: samtools.MachineRouteModels, Base: "https://api.example.test/ai/v1"})
			if err != nil || grant.Key != "fixture-chat-key" {
				t.Fatalf("grant = %+v, %v", grant, err)
			}
			if auth != "Bearer fixture-slot-secret" || path != "/slots/ws-1"+samtools.MachineRoutePath {
				t.Fatalf("broker got %q at %q", auth, path)
			}
		})
	}
}

// Without its own namespace identity the agent could not tell a host-network container apart, so
// the real config must carry it, read from this process.
func TestSamToolsConfigCarriesTheAgentsOwnNamespaceAndTunables(t *testing.T) {
	own, err := samtools.NamespaceID("/proc/self/ns/net")
	if err != nil {
		t.Skipf("own network namespace unreadable: %v", err)
	}
	got := samToolsConfig(&config.Config{
		SamToolsProxyEnabled:        true,
		SamToolsProxyInspectTimeout: 7 * time.Second,
		SamToolsProxyIdleTimeout:    9 * time.Second,
	})
	if got.HostNamespaceID == "" || got.HostNamespaceID != own {
		t.Fatalf("HostNamespaceID = %q, want this process's %q", got.HostNamespaceID, own)
	}
	if got.InspectTimeout != 7*time.Second || got.Proxy.IdleTimeout != 9*time.Second {
		t.Fatalf("inspect %v / idle %v not taken from config", got.InspectTimeout, got.Proxy.IdleTimeout)
	}
}

// The proxy reaches chats only if the server built by New hands its config to every session host.
func TestNewServerWiresTheSamToolsProxyIntoSessionHosts(t *testing.T) {
	_, jwksURL := startWorkspaceCreateJWKSServer(t)
	dir := t.TempDir()
	srv, err := New(&config.Config{
		NodeID:                      "node-sam-tools",
		ControlPlaneURL:             "https://api.example.com",
		JWKSEndpoint:                jwksURL,
		JWTIssuer:                   "test-issuer",
		JWTAudience:                 "workspace-terminal",
		CookieName:                  "vm_session",
		SessionTTL:                  time.Hour,
		SessionCleanupInterval:      time.Hour,
		SessionMaxCount:             10,
		WorkspaceDir:                dir,
		PersistenceDBPath:           filepath.Join(dir, "persistence.db"),
		ErrorReportDBPath:           filepath.Join(dir, "errors.db"),
		ErrorReportSpoolDir:         filepath.Join(dir, "error-spool"),
		EventStoreDBPath:            filepath.Join(dir, "events.db"),
		MetricsDBPath:               filepath.Join(dir, "metrics.db"),
		MetricsInterval:             time.Hour,
		HTTPCallbackTimeout:         time.Second,
		WorkspaceBuildQueueDepth:    1,
		SamToolsProxyEnabled:        true,
		SamAIProxyLocalEnabled:      true,
		SamToolsProxyInspectTimeout: 7 * time.Second,
	})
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
	got := srv.acpConfig.SamTools
	if !got.AIRoute {
		t.Fatal("session hosts are not told to use the local AI route")
	}
	if !got.Enabled || got.Inspector == nil || got.Proxy.Transport == nil || got.InspectTimeout != 7*time.Second {
		t.Fatalf("session hosts get SAM tools config enabled=%v inspector=%v transport=%v inspect=%v",
			got.Enabled, got.Inspector != nil, got.Proxy.Transport != nil, got.InspectTimeout)
	}
	if own, err := samtools.NamespaceID("/proc/self/ns/net"); err == nil && got.HostNamespaceID != own {
		t.Fatalf("HostNamespaceID = %q, want this process's %q", got.HostNamespaceID, own)
	}
	// The shared namespace follows the workspace network main sets after New: none on root's
	// daemon, the daemon's namespace on a node on the Docker user's daemon, re-read on every start.
	if got.SharedNamespaceID == nil {
		t.Fatal("session hosts get no SharedNamespaceID")
	}
	if id, err := got.SharedNamespaceID(); err != nil || id != "" {
		t.Fatalf("root's daemon: SharedNamespaceID() = %q, %v; want none", id, err)
	}
	srv.SetWorkspaceNetwork(fixedNetwork{netns.Target{Path: "/proc/4242/ns/net", ID: "4:4026532777"}})
	if id, err := got.SharedNamespaceID(); err != nil || id != "4:4026532777" {
		t.Fatalf("Docker user's daemon: SharedNamespaceID() = %q, %v", id, err)
	}
	srv.SetWorkspaceNetwork(&unresolvableNetwork{})
	if _, err := got.SharedNamespaceID(); err == nil {
		t.Fatal("an unreadable daemon namespace must be an error, not none")
	}
}

type fixedNetwork struct{ target netns.Target }

func (n fixedNetwork) NetworkNamespace() (netns.Target, error) { return n.target, nil }

// A renewal installed by the server reaches the chat's listener: the next call carries the new
// token, and the agent keeps running (it holds no token, so nothing in it needs replacing).
func TestRotatedSamMcpTokenReachesTheChatsListenerWithoutARestart(t *testing.T) {
	h := newRelayHarness(t)
	listener := startChatWithSamToolsListener(t, h.server, relayTestWorkspaceID, "chat-1")
	h.server.sessionHostMu.Lock()
	h.server.sessionMcpServers = map[string][]acp.McpServerEntry{
		relayTestWorkspaceID + ":chat-1": {{Name: acp.SamMcpServerName, URL: listener.samURL, Token: "fixture-sam-token"}},
	}
	h.server.sessionHostMu.Unlock()

	if !h.server.installRotatedSessionMcpServers(relayTestWorkspaceID, "chat-1", "fixture-sam-token",
		[]acp.McpServerEntry{{Name: acp.SamMcpServerName, URL: listener.samURL, Token: "fixture-renewed-token"}}) {
		t.Fatal("the renewed token was not installed")
	}
	res, err := http.Post(listener.url(), "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if got := listener.lastAuth.Load(); res.StatusCode != http.StatusOK || got == nil || *got != "Bearer fixture-renewed-token" {
		t.Fatalf("status %d; the call after renewal did not carry the renewed token", res.StatusCode)
	}
	if listener.host.Status() != acp.HostReady {
		t.Fatalf("agent status %s after renewal, want it still running", listener.host.Status())
	}
}

// On a person's own Linux machine the machine service holds the chat's listener, and this agent only
// knows it from SAM's entry: a stand-in at a local address. Both relay paths refuse that port by
// identity, so no forwarder reaches it, with or without relay headers. A neighbouring dev-server port
// of the same workspace is the control.
func TestRelaysRefuseAListenerTheMachineServiceHolds(t *testing.T) {
	h := newRelayHarness(t)
	var hits atomic.Int32
	machineListener := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, "listener")
	}))
	defer machineListener.Close()
	port := machineListener.Listener.Addr().(*net.TCPAddr).Port
	devServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "dev server ok")
	}))
	defer devServer.Close()
	devPort := devServer.Listener.Addr().(*net.TCPAddr).Port
	h.server.sessionHostMu.Lock()
	if h.server.sessionMcpServers == nil {
		h.server.sessionMcpServers = map[string][]acp.McpServerEntry{}
	}
	h.server.sessionMcpServers[relayTestWorkspaceID+":chat-1"] = []acp.McpServerEntry{
		{Name: acp.SamMcpServerName, URL: fmt.Sprintf("http://127.0.0.1:%d/mcp", port), Token: acp.SamToolsStandInPrefix + "fixture"},
	}
	h.server.sessionHostMu.Unlock()

	for _, tc := range []struct {
		name string
		req  *http.Request
	}{
		{"workspace port URL", h.apiPortRequest(port, samtools.Path, "", true)},
		{"local forward", h.localForwardRequest(port, samtools.Path)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status, body := doRelayRequest(t, tc.req)
			if status != http.StatusForbidden || !strings.Contains(body, "reserved for the SAM workspace agent") {
				t.Fatalf("status = %d body = %q, want 403 reserved-port", status, body)
			}
		})
	}
	if n := hits.Load(); n != 0 {
		t.Fatalf("refused relays reached the listener %d times", n)
	}
	if status, body := doRelayRequest(t, h.localForwardRequest(devPort, "/app")); status != http.StatusOK || body != "dev server ok" {
		t.Fatalf("neighbouring port: status = %d body = %q", status, body)
	}
	if h.server.isSamToolsProxyPort("01KR1000000000000000000099", port) {
		t.Fatal("another workspace refuses this workspace's listener port")
	}
}

// After the workspace's agent restarts, no chat is in memory until it is used again, while the
// machine service has already reopened the listeners: the persisted entry must still be refused.
func TestRelaysRefuseAMachineListenerAfterTheAgentRestarts(t *testing.T) {
	h := newRelayHarness(t)
	store, err := persistence.Open(filepath.Join(t.TempDir(), "vm-agent.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	h.server.store = store
	var hits atomic.Int32
	machineListener := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = io.WriteString(w, "listener")
	}))
	defer machineListener.Close()
	port := machineListener.Listener.Addr().(*net.TCPAddr).Port
	devServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "dev server ok")
	}))
	defer devServer.Close()
	devPort := devServer.Listener.Addr().(*net.TCPAddr).Port
	entries := []acp.McpServerEntry{
		{Name: acp.SamMcpServerName, URL: fmt.Sprintf("http://127.0.0.1:%d/mcp", port), Token: acp.SamToolsStandInPrefix + "fixture"},
	}
	if err := store.UpsertSessionMcpServers(relayTestWorkspaceID, "chat-1", toPersistedMcpServers(entries)); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name string
		req  *http.Request
	}{
		{"workspace port URL", h.apiPortRequest(port, samtools.Path, "", true)},
		{"local forward", h.localForwardRequest(port, samtools.Path)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status, body := doRelayRequest(t, tc.req)
			if status != http.StatusForbidden || !strings.Contains(body, "reserved for the SAM workspace agent") {
				t.Fatalf("status = %d body = %q, want 403 reserved-port", status, body)
			}
		})
	}
	if n := hits.Load(); n != 0 {
		t.Fatalf("refused relays reached the listener %d times", n)
	}
	if status, body := doRelayRequest(t, h.localForwardRequest(devPort, "/app")); status != http.StatusOK || body != "dev server ok" {
		t.Fatalf("neighbouring port: status = %d body = %q", status, body)
	}
	if h.server.isSamToolsProxyPort("01KR1000000000000000000099", port) {
		t.Fatal("another workspace refuses this workspace's listener port")
	}
}

// A host taken out of the map to be stopped or suspended outside sessionHostMu keeps its SAM tools
// listener open until it has stopped; until then its port is still refused. Once stopped, it is not.
// launchSignal tells when the agent process has been launched, which happens while the start holds
// the session host.
type launchSignal struct {
	acp.ProcessLauncher
	launched chan struct{}
}

func (l launchSignal) Start(cfg acp.ProcessConfig) (*acp.AgentProcess, error) {
	process, err := l.ProcessLauncher.Start(cfg)
	close(l.launched)
	return process, err
}

func TestASamToolsListenerStaysRefusedWhileItsHostStops(t *testing.T) {
	// Every path that takes a host out of the map and stops it outside sessionHostMu. A stop waits
	// for an agent start in progress, and the chat's listener stays open until it ends.
	paths := map[string]func(s *Server){
		"workspace stop":        func(s *Server) { s.stopSessionHostsForWorkspace(relayTestWorkspaceID) },
		"workspace evicted":     func(s *Server) { s.stopSessionHostsForWorkspaceEviction(relayTestWorkspaceID) },
		"chat suspended":        func(s *Server) { s.suspendSessionHost(relayTestWorkspaceID, "chat-1") },
		"agent process stopped": func(s *Server) { s.stopResumableAgentProcess(relayTestWorkspaceID, "chat-1") },
		"degraded restore": func(s *Server) {
			s.prepareFreshSessionAfterDegradedRestore(relayTestWorkspaceID, "chat-1", errors.New("degraded"))
		},
		"restart": func(s *Server) { s.endAgentsUntilNextStart(relayTestWorkspaceID) },
	}
	for name, stop := range paths {
		t.Run(name, func(t *testing.T) {
			server, _ := newMcpTestServer(t)
			// The fixture agent never answers session/new, so the start holds the host until it times out.
			launched := make(chan struct{})
			launcher := launchSignal{providerLimitFixtureLauncher{json.RawMessage("hangnew")}, launched}
			listener := newSamToolsFixtureChat(t, relayTestWorkspaceID, "chat-1", launcher, 1500)
			registerSessionHost(server, relayTestWorkspaceID, "chat-1", listener.host)
			go listener.host.SelectAgent(context.Background(), "claude-code")
			select { // from here the start holds the host until session/new times out
			case <-launched:
			case <-time.After(10 * time.Second):
				t.Fatal("the agent was not launched")
			}
			port := listener.port()
			if port == 0 {
				t.Fatal("the chat's start opened no SAM tools listener")
			}

			stopped := make(chan struct{})
			go func() { stop(server); close(stopped) }()
			waitUntil(t, func() bool {
				server.sessionHostMu.Lock()
				defer server.sessionHostMu.Unlock()
				return server.sessionHosts[relayTestWorkspaceID+":chat-1"] == nil
			}, "the host taken out of the map")
			select {
			case <-stopped:
				t.Fatal("the stop did not wait for the start; nothing was tested")
			default:
			}
			if !server.isSamToolsProxyPort(relayTestWorkspaceID, port) {
				t.Fatal("the listener of a stopping host is not refused")
			}
			if server.isSamToolsProxyPort("01KR1000000000000000000099", port) {
				t.Fatal("a stopping host's listener is refused in another workspace")
			}
			select {
			case <-stopped:
			case <-time.After(10 * time.Second):
				t.Fatal("the stop did not end")
			}
			server.sessionHostMu.Lock()
			left := len(server.stoppingSessionHosts)
			server.sessionHostMu.Unlock()
			if left != 0 {
				t.Fatalf("%d hosts are still listed as stopping", left)
			}
		})
	}
}
