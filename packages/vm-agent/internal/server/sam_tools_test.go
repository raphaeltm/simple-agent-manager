package server

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/samtools"
)

// samToolsListener is a chat's SAM tools listener as the session host opens it, with a control
// plane behind it that counts what reaches it. Whatever reaches the listener acts as the chat.
type samToolsListener struct {
	proxy *samtools.Proxy
	hits  atomic.Int32
}

func newSamToolsListener(t *testing.T) *samToolsListener {
	t.Helper()
	l := &samToolsListener{}
	controlPlane := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		l.hits.Add(1)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	t.Cleanup(controlPlane.Close)
	proxy, err := samtools.Open(samtools.Config{Transport: controlPlane.Client().Transport}, samtools.ContainerNamespace{}, func() (string, string, bool) {
		return controlPlane.URL + "/mcp", "fixture-sam-token", true
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = proxy.Close() })
	l.proxy = proxy
	return l
}

// registerChatWithListener adds a session host for a chat of workspaceID whose SAM tools listener
// is on port. Opening a real listener needs a container's namespace, so the port getter is
// replaced; the lookup over the workspace's session hosts is the production one.
func registerChatWithListener(s *Server, workspaceID, sessionID string, port int) {
	host := acp.NewSessionHost(acp.SessionHostConfig{GatewayConfig: acp.GatewayConfig{WorkspaceID: workspaceID, SessionID: sessionID}})
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	if s.sessionHosts == nil {
		s.sessionHosts = map[string]*acp.SessionHost{}
	}
	s.sessionHosts[workspaceID+":"+sessionID] = host
	previous := s.samToolsPortOfForTest
	s.samToolsPortOfForTest = func(h *acp.SessionHost) int {
		if h == host {
			return port
		}
		if previous != nil {
			return previous(h)
		}
		return 0
	}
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
	listener := newSamToolsListener(t)
	registerChatWithListener(h.server, relayTestWorkspaceID, "chat-1", listener.proxy.Port())

	for _, tc := range []struct {
		name string
		req  *http.Request
	}{
		{"workspace port URL", h.apiPortRequest(listener.proxy.Port(), samtools.Path, "", true)},
		{"local forward", h.localForwardRequest(listener.proxy.Port(), samtools.Path)},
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
	res, err := http.Post(listener.proxy.URL(), "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusOK || listener.hits.Load() != 1 {
		t.Fatalf("direct call status %d, hits %d", res.StatusCode, listener.hits.Load())
	}
}

// Controls: an ordinary dev-server port of the same workspace is still relayed while a chat has a
// listener, and another workspace's listener port does not block this workspace's relay.
func TestRelaysStillServeOrdinaryPortsWhileAChatHasASamToolsListener(t *testing.T) {
	h := newRelayHarness(t)
	devServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "dev server ok")
	}))
	defer devServer.Close()
	devPort := devServer.Listener.Addr().(*net.TCPAddr).Port
	listener := newSamToolsListener(t)
	registerChatWithListener(h.server, relayTestWorkspaceID, "chat-1", listener.proxy.Port())
	registerChatWithListener(h.server, "01KR1000000000000000000099", "chat-2", devPort)

	if status, body := doRelayRequest(t, h.apiPortRequest(devPort, "/app", "", true)); status != http.StatusOK || body != "dev server ok" {
		t.Fatalf("port URL: status = %d body = %q", status, body)
	}
	if status, body := doRelayRequest(t, h.localForwardRequest(devPort, "/app")); status != http.StatusOK || body != "dev server ok" {
		t.Fatalf("local forward: status = %d body = %q", status, body)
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

func TestSamToolsConfigIsOnlyEnabledForDevcontainerAgents(t *testing.T) {
	for _, tc := range []struct {
		name string
		cfg  config.Config
		want bool
	}{
		{"rented VM", config.Config{SamToolsProxyEnabled: true}, true},
		{"switched off", config.Config{SamToolsProxyEnabled: false}, false},
		{"standalone (Instant, own machine)", config.Config{SamToolsProxyEnabled: true, Role: config.RoleStandalone}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := samToolsConfig(&tc.cfg)
			if got.Enabled != tc.want {
				t.Fatalf("Enabled = %v, want %v", got.Enabled, tc.want)
			}
			if got.Proxy.Transport == nil || got.Inspector == nil {
				t.Fatal("proxy transport or container inspector missing")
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
