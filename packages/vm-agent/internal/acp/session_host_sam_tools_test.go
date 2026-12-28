package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	neturl "net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
	"github.com/workspace/vm-agent/internal/samtools"
)

// samEndpoint stands in for https://api.<domain>/mcp and records the Authorization it receives.
type samEndpoint struct {
	*httptest.Server
	mu    sync.Mutex
	auths []string
}

func newSamEndpoint(t *testing.T) *samEndpoint {
	t.Helper()
	e := &samEndpoint{}
	e.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		e.mu.Lock()
		e.auths = append(e.auths, r.Header.Get("Authorization"))
		e.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}`)
	}))
	t.Cleanup(e.Close)
	return e
}

func (e *samEndpoint) seen() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]string(nil), e.auths...)
}

// mcpCapturingAgent is a minimal ACP agent that records the mcpServers of each session request.
type mcpCapturingAgent struct {
	mu      sync.Mutex
	servers [][]map[string]any
}

func (a *mcpCapturingAgent) serve(reader io.Reader, writer io.Writer) {
	go func() {
		scanner := bufio.NewScanner(reader)
		scanner.Buffer(make([]byte, 64*1024), 1024*1024)
		for scanner.Scan() {
			var req struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
				Params struct {
					McpServers []map[string]any `json:"mcpServers"`
				} `json:"params"`
			}
			if err := json.Unmarshal(scanner.Bytes(), &req); err != nil || len(req.ID) == 0 {
				continue
			}
			result := map[string]any{}
			switch req.Method {
			case acpsdk.AgentMethodInitialize:
				result = map[string]any{"protocolVersion": acpsdk.ProtocolVersionNumber,
					"agentCapabilities": map[string]any{"loadSession": true}, "authMethods": []any{}}
			case acpsdk.AgentMethodSessionNew, acpsdk.AgentMethodSessionLoad:
				a.mu.Lock()
				a.servers = append(a.servers, req.Params.McpServers)
				a.mu.Unlock()
				if req.Method == acpsdk.AgentMethodSessionNew {
					result["sessionId"] = "fixture-session"
				}
			}
			data, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
			if _, err := writer.Write(append(data, '\n')); err != nil {
				return
			}
		}
	}()
}

func (a *mcpCapturingAgent) last(t *testing.T) []map[string]any {
	t.Helper()
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.servers) == 0 {
		t.Fatal("agent received no session request")
	}
	return a.servers[len(a.servers)-1]
}

type samToolsFixture struct {
	host     *SessionHost
	agent    *mcpCapturingAgent
	endpoint *samEndpoint
	reporter *recordingErrorReporter
	// startups is appended by StartProcess, which a crash restart calls from the monitor goroutine.
	startupsMu sync.Mutex
	startups   []*agentStartup
}

func (f *samToolsFixture) startCount() int {
	f.startupsMu.Lock()
	defer f.startupsMu.Unlock()
	return len(f.startups)
}

func (f *samToolsFixture) lastStartup(t *testing.T) *agentStartup {
	t.Helper()
	f.startupsMu.Lock()
	defer f.startupsMu.Unlock()
	if len(f.startups) == 0 {
		t.Fatal("no agent process was started")
	}
	return f.startups[len(f.startups)-1]
}

// newSamToolsFixture builds a SessionHost for a devcontainer chat, the way server.go configures it
// on a rented VM. The container is this test process: the inspector reports its PID, and the
// listener seam opens on loopback because creating a network namespace needs root (the real
// namespace listener is covered by internal/samtools/netns_linux_test.go).
func newSamToolsFixture(t *testing.T, cfg func(*SamToolsConfig)) *samToolsFixture {
	t.Helper()
	installStatefulFakeDocker(t, t.TempDir(), filepath.Join(t.TempDir(), "config.toml"))
	f := &samToolsFixture{agent: &mcpCapturingAgent{}, endpoint: newSamEndpoint(t), reporter: &recordingErrorReporter{}}
	samCfg := SamToolsConfig{
		Enabled: true,
		Proxy: samtools.Config{
			Transport: f.endpoint.Client().Transport,
			Listen:    func(string, int) (net.Listener, error) { return net.Listen("tcp", "127.0.0.1:0") },
		},
		Inspector:      func(context.Context, string) (int, error) { return os.Getpid(), nil },
		InspectTimeout: 5 * time.Second,
		// The "container" is this process, so its namespace is the test host's; a different host
		// identity keeps it from counting as host networking (covered in the linux test file).
		HostNamespaceID: "fixture-host-namespace",
	}
	if cfg != nil {
		cfg(&samCfg)
	}
	f.host = NewSessionHost(SessionHostConfig{
		GatewayConfig: GatewayConfig{
			WorkspaceID:          "ws-sam-tools",
			SessionID:            "chat-sam-tools",
			ContainerWorkDir:     "/workspace",
			ContainerUser:        "testuser",
			ContainerResolver:    func() (string, error) { return "container-1", nil },
			InitTimeoutMs:        2000,
			NewSessionTimeoutMs:  2000,
			LoadSessionTimeoutMs: 2000,
			ErrorReporter:        f.reporter,
			SamTools:             samCfg,
		},
		StartProcess: func(startup *agentStartup) (agentProcess, error) {
			f.startupsMu.Lock()
			f.startups = append(f.startups, startup)
			f.startupsMu.Unlock()
			process, agentStdin, agentStdout := newFakeAgentProcess(time.Now(), true)
			t.Cleanup(func() {
				_ = process.Stop()
				_ = agentStdin.Close()
				_ = agentStdout.Close()
			})
			f.agent.serve(agentStdin, agentStdout)
			return process, nil
		},
	})
	t.Cleanup(f.host.Stop)
	f.host.SetMcpServers([]McpServerEntry{
		{Name: SamMcpServerName, URL: f.endpoint.URL + "/mcp", Token: "fixture-sam-token"},
		{Name: "custom-tools", URL: "https://custom.example/mcp", Token: "fixture-custom-token"},
	})
	return f
}

func (f *samToolsFixture) start(t *testing.T, previousSessionID string) {
	t.Helper()
	f.host.agentType = "claude-code"
	err := f.host.startSelectedAgent(context.Background(), "claude-code",
		&agentCredential{credential: "fixture-api-key", credentialKind: "api-key"},
		&agentSettingsPayload{}, previousSessionID, false)
	if err != nil {
		t.Fatalf("agent start failed: %v", err)
	}
}

func serverNamed(t *testing.T, servers []map[string]any, name string) map[string]any {
	t.Helper()
	for _, s := range servers {
		if s["name"] == name {
			return s
		}
	}
	t.Fatalf("no MCP server named %q in %v", name, servers)
	return nil
}

func headerValues(server map[string]any) []string {
	var out []string
	headers, _ := server["headers"].([]any)
	for _, h := range headers {
		if m, ok := h.(map[string]any); ok {
			out = append(out, m["name"].(string)+": "+m["value"].(string))
		}
	}
	return out
}

// urlPort is the port of a local SAM tools address.
func urlPort(t *testing.T, raw string) int {
	t.Helper()
	u, err := neturl.Parse(raw)
	if err != nil {
		t.Fatalf("parse %q: %v", raw, err)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil || port == 0 {
		t.Fatalf("no port in %q", raw)
	}
	return port
}

func callMcp(t *testing.T, url string) int {
	t.Helper()
	res, err := http.Post(url, "application/json", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	if err != nil {
		t.Fatalf("call %s: %v", url, err)
	}
	res.Body.Close()
	return res.StatusCode
}

// The whole point: the agent is told a local address and no credential, and a call to that address
// still reaches SAM with the chat's token. Driven through the production start (startSelectedAgent),
// for a new and a resumed session.
func TestSamToolsProxy_AgentGetsLocalAddressAndNoTokenAndCallsStillReachSAM(t *testing.T) {
	for _, previous := range []string{"", "fixture-session"} {
		name := map[string]string{"": "new session", "fixture-session": "resumed session"}[previous]
		t.Run(name, func(t *testing.T) {
			f := newSamToolsFixture(t, nil)
			f.start(t, previous)

			sam := serverNamed(t, f.agent.last(t), SamMcpServerName)
			url, _ := sam["url"].(string)
			if !strings.HasPrefix(url, "http://127.0.0.1:") || !strings.HasSuffix(url, samtools.Path) {
				t.Fatalf("SAM tools URL = %q, want the local proxy", url)
			}
			// The relay guard refuses SamToolsProxyPort(); it must be the port the agent calls.
			if got := urlPort(t, url); got != f.host.SamToolsProxyPort() {
				t.Fatalf("agent calls port %d, relay guard refuses port %d", got, f.host.SamToolsProxyPort())
			}
			if got := headerValues(sam); len(got) != 0 {
				t.Fatalf("SAM tools entry carries %d header(s); the agent must hold no credential", len(got))
			}
			// Other MCP servers are the user's own and keep their configuration.
			custom := serverNamed(t, f.agent.last(t), "custom-tools")
			if custom["url"] != "https://custom.example/mcp" || len(headerValues(custom)) != 1 {
				t.Fatal("a user MCP server was changed")
			}
			if !f.host.AgentUsesSamToolsProxy() {
				t.Fatal("host does not report its agent as proxied")
			}
			// Nothing the agent process receives carries the token.
			for _, env := range f.lastStartup(t).envVars {
				if strings.Contains(env, "fixture-sam-token") {
					t.Fatal("agent environment contains the SAM token")
				}
			}

			if status := callMcp(t, url); status != http.StatusOK {
				t.Fatalf("call through the local address: status %d", status)
			}
			if seen := f.endpoint.seen(); len(seen) != 1 || seen[0] != "Bearer fixture-sam-token" {
				t.Fatal("SAM did not receive the call with the chat's token")
			}
		})
	}
}

// Renewal replaces the token through SetMcpServers. A proxied agent keeps its address and the next
// call carries the new token, with no restart of the agent.
func TestSamToolsProxy_RenewedTokenIsUsedWithoutRestartingTheAgent(t *testing.T) {
	f := newSamToolsFixture(t, nil)
	f.start(t, "")
	url := serverNamed(t, f.agent.last(t), SamMcpServerName)["url"].(string)

	f.host.SetMcpServers([]McpServerEntry{{Name: SamMcpServerName, URL: f.endpoint.URL + "/mcp", Token: "fixture-renewed-token"}})
	callMcp(t, url)

	if seen := f.endpoint.seen(); len(seen) != 1 || seen[0] != "Bearer fixture-renewed-token" {
		t.Fatal("call after renewal did not carry the renewed token")
	}
	if n := f.startCount(); n != 1 {
		t.Fatalf("agent started %d times, want 1", n)
	}
}

// An agent restart in the same container keeps the same listener, so a chat's address is stable
// across crash recovery; stopping the host closes it.
func TestSamToolsProxy_RestartKeepsTheListenerAndStopClosesIt(t *testing.T) {
	f := newSamToolsFixture(t, nil)
	f.start(t, "")
	first := serverNamed(t, f.agent.last(t), SamMcpServerName)["url"].(string)
	port := f.host.SamToolsProxyPort()

	f.host.mu.Lock()
	f.host.stopCurrentAgentLocked()
	f.host.mu.Unlock()
	f.start(t, "fixture-session")
	second := serverNamed(t, f.agent.last(t), SamMcpServerName)["url"].(string)
	if second != first || f.host.SamToolsProxyPort() != port || port == 0 {
		t.Fatalf("restart changed the address: %q -> %q", first, second)
	}

	f.host.Stop()
	if f.host.SamToolsProxyPort() != 0 || f.host.AgentUsesSamToolsProxy() {
		t.Fatal("stopped host still reports a SAM tools listener")
	}
	if _, err := http.Post(first, "application/json", strings.NewReader(`{}`)); err == nil {
		t.Fatal("listener still answers after the host stopped")
	}
}

// Codex reads SAM tools from config.toml. Proxied, the file points at the local address and names
// no token variable, and no SAM_MCP_TOKEN is put in the agent's environment.
func TestSamToolsProxy_CodexConfigHasNoTokenWhenProxied(t *testing.T) {
	for _, tc := range []struct {
		name    string
		proxied bool
	}{{"proxied", true}, {"direct control", false}} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			configPath := filepath.Join(dir, "config.toml")
			f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = tc.proxied })
			installStatefulFakeDocker(t, dir, configPath)
			f.host.SetMcpServers([]McpServerEntry{{Name: SamMcpServerName, URL: f.endpoint.URL + "/mcp", Token: "fixture-sam-token"}})

			// The real start path: the proxy must be open, and its address in place, before the
			// startup config is written and the process environment is built.
			f.host.agentType = "openai-codex"
			if err := f.host.startSelectedAgent(context.Background(), "openai-codex",
				&agentCredential{credential: "fixture-api-key", credentialKind: "api-key"},
				&agentSettingsPayload{}, "", false); err != nil {
				t.Fatalf("Codex start failed: %v", err)
			}
			startup := f.lastStartup(t)
			data, err := os.ReadFile(configPath)
			if err != nil {
				t.Fatal(err)
			}
			config := string(data)
			envHasToken := false
			for _, env := range startup.envVars {
				if strings.HasPrefix(env, "SAM_MCP_TOKEN") || strings.Contains(env, "fixture-sam-token") {
					envHasToken = true
				}
			}
			if tc.proxied {
				if !strings.Contains(config, "http://127.0.0.1:") || strings.Contains(config, "bearer_token_env_var") || envHasToken {
					t.Fatalf("proxied Codex config still references a token (env token: %v):\n%s", envHasToken, config)
				}
				return
			}
			if !strings.Contains(config, f.endpoint.URL) || !strings.Contains(config, "bearer_token_env_var") || !envHasToken {
				t.Fatalf("direct Codex config lost its token:\n%s", config)
			}
		})
	}
}

// Until fail-closed lands (tasks/backlog/2026-12-28-sam-tools-proxy-fail-closed.md), a start that
// cannot be proxied for one of these reasons gets the direct configuration, as before the proxy,
// and the reason is reported so staging can count fallbacks. A fallback agent is never reported as
// proxied, so token renewal still restarts it.
func TestSamToolsProxy_TemporarilyFallsBackToDirectConfig_PendingFailClosed(t *testing.T) {
	for _, tc := range []struct {
		reason string
		cfg    func(*SamToolsConfig)
	}{
		{samToolsFallbackNotConfigured, func(c *SamToolsConfig) { c.Inspector = nil }},
		{samToolsFallbackNotConfigured + " (own namespace unreadable)", func(c *SamToolsConfig) { c.HostNamespaceID = "" }},
	} {
		t.Run(tc.reason, func(t *testing.T) {
			f := newSamToolsFixture(t, tc.cfg)
			f.start(t, "")
			f.assertDirectConfig(t)
			f.assertFallbackReported(t, strings.SplitN(tc.reason, " ", 2)[0])
		})
	}
	t.Run(samToolsFallbackEndpointNotHTTPS, func(t *testing.T) {
		f := newSamToolsFixture(t, nil)
		plain := strings.Replace(f.endpoint.URL, "https://", "http://", 1) + "/mcp"
		f.host.SetMcpServers([]McpServerEntry{{Name: SamMcpServerName, URL: plain, Token: "fixture-sam-token"}})
		f.start(t, "")
		if f.host.AgentUsesSamToolsProxy() || f.host.SamToolsProxyPort() != 0 {
			t.Fatal("an endpoint the proxy would refuse got a listener")
		}
		if serverNamed(t, f.agent.last(t), SamMcpServerName)["url"] != plain {
			t.Fatal("fallback did not keep the direct endpoint")
		}
		f.assertFallbackReported(t, samToolsFallbackEndpointNotHTTPS)
	})
}

// Code inside the container can make these fail on purpose: take every port or drop loopback (the
// listener fails), or stop its own container as the start inspects it (the namespace cannot be
// found). Falling back to the token there would hand it to exactly what the proxy keeps it from, so
// the start goes ahead without SAM tools: no entry, no address variable, no token anywhere.
func TestSamToolsProxy_FailuresTheContainerCanCauseWithholdSamTools(t *testing.T) {
	for _, tc := range []struct {
		reason string
		cfg    func(*SamToolsConfig)
	}{
		{samToolsFallbackListenerFailed, func(c *SamToolsConfig) {
			c.Proxy.Listen = func(string, int) (net.Listener, error) { return nil, errors.New("listen: address already in use") }
		}},
		{samToolsFallbackNamespaceUnresolved, func(c *SamToolsConfig) {
			c.Inspector = func(context.Context, string) (int, error) { return 0, nil } // container not running
		}},
	} {
		t.Run(tc.reason, func(t *testing.T) {
			f := newSamToolsFixture(t, tc.cfg)
			f.start(t, "")
			f.assertWithheld(t, tc.reason)
		})
	}
}

func (f *samToolsFixture) assertWithheld(t *testing.T, reason string) {
	t.Helper()
	for _, s := range f.agent.last(t) {
		if s["name"] == SamMcpServerName {
			t.Fatalf("withheld start still has a SAM tools entry: %v", s)
		}
	}
	if custom := serverNamed(t, f.agent.last(t), "custom-tools"); custom["url"] != "https://custom.example/mcp" {
		t.Fatal("control: the user's own MCP server must be kept")
	}
	for _, env := range f.lastStartup(t).envVars {
		if strings.Contains(env, "fixture-sam-token") || strings.HasPrefix(env, SamToolsURLEnvVar+"=") || strings.HasPrefix(env, "SAM_MCP_TOKEN=") {
			t.Fatalf("withheld start leaked SAM tools access through env: %q", strings.SplitN(env, "=", 2)[0])
		}
	}
	if !f.host.AgentUsesSamToolsProxy() || f.host.SamToolsProxyPort() != 0 {
		t.Fatal("withheld agent must hold no token (no renewal restart) and have no listener")
	}
	var withheld []lifecycleReport
	for _, r := range f.reporter.reports {
		if r.level == "warn" && r.context["outcome"] == "withheld" {
			withheld = append(withheld, r)
		}
		if r.level == "warn" && r.context["outcome"] == "direct" {
			t.Fatalf("withheld start also reported a direct fallback: %+v", r)
		}
	}
	if len(withheld) != 1 || withheld[0].context["reason"] != reason || withheld[0].context["runtime"] != "devcontainer" {
		t.Fatalf("withheld reports = %+v, want one with reason %q", withheld, reason)
	}
}

// A restart that withholds SAM tools must not leave the previous start's listener serving inside
// the container: withheld means the container has no SAM tools access at all.
func TestSamToolsProxy_WithheldRestartClosesTheEarlierListener(t *testing.T) {
	var containerGone atomic.Bool
	f := newSamToolsFixture(t, func(c *SamToolsConfig) {
		c.Inspector = func(context.Context, string) (int, error) {
			if containerGone.Load() {
				return 0, nil // not running: the namespace cannot be resolved
			}
			return os.Getpid(), nil
		}
	})
	f.start(t, "")
	first := serverNamed(t, f.agent.last(t), SamMcpServerName)["url"].(string)
	if callMcp(t, first) != http.StatusOK {
		t.Fatal("control: the first start's listener must answer")
	}

	containerGone.Store(true)
	f.host.mu.Lock()
	f.host.stopCurrentAgentLocked()
	f.host.mu.Unlock()
	f.start(t, "fixture-session")

	f.assertWithheld(t, samToolsFallbackNamespaceUnresolved)
	if _, err := http.Post(first, "application/json", strings.NewReader(`{}`)); err == nil {
		t.Fatal("the earlier listener still answers after a withheld restart")
	}
}

// Shell commands find the local address in SAM_MCP_URL (webhook claims are not an MCP call). It is
// set only for a proxied process, and a value inherited from elsewhere never survives.
func TestSamToolsProxy_AddressVariableOnlyWhenProxied(t *testing.T) {
	envValue := func(env []string) (string, int) {
		var value string
		count := 0
		for _, e := range env {
			if v, ok := strings.CutPrefix(e, SamToolsURLEnvVar+"="); ok {
				value, count = v, count+1
			}
		}
		return value, count
	}
	t.Run("proxied", func(t *testing.T) {
		f := newSamToolsFixture(t, nil)
		f.start(t, "")
		url := serverNamed(t, f.agent.last(t), SamMcpServerName)["url"].(string)
		if got, n := envValue(f.lastStartup(t).envVars); n != 1 || got != url {
			t.Fatalf("%s = %q (%d entries), want the local address %q", SamToolsURLEnvVar, got, n, url)
		}
		for _, e := range f.lastStartup(t).envVars {
			if strings.HasPrefix(e, SamToolsLocalTokenEnvVar+"=") {
				t.Fatalf("this process's own listener asks for nothing, yet %s is set", SamToolsLocalTokenEnvVar)
			}
		}
	})
	t.Run("direct", func(t *testing.T) {
		f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = false })
		f.start(t, "")
		if _, n := envValue(f.lastStartup(t).envVars); n != 0 {
			t.Fatal("direct agent got a local SAM tools address")
		}
	})
	t.Run("inherited value is replaced", func(t *testing.T) {
		f := newSamToolsFixture(t, nil)
		f.host.samTools.agentURL.Store(nil)
		if _, n := envValue(f.host.withSamToolsURLEnv([]string{SamToolsURLEnvVar + "=http://elsewhere/mcp", "KEEP=1"})); n != 0 {
			t.Fatal("an inherited address survived for a direct agent")
		}
		local := "http://127.0.0.1:1/mcp"
		f.host.samTools.agentURL.Store(&local)
		env := f.host.withSamToolsURLEnv([]string{SamToolsURLEnvVar + "=http://elsewhere/mcp", "KEEP=1"})
		if got, n := envValue(env); n != 1 || got != local || !slices.Contains(env, "KEEP=1") {
			t.Fatalf("env = %v, want only the local address and the other variables kept", env)
		}
	})
}

// Suspend stops the agent for good until a resume starts a new one, so nothing may keep listening
// in the container meanwhile.
func TestSamToolsProxy_SuspendClosesTheListener(t *testing.T) {
	f := newSamToolsFixture(t, nil)
	f.start(t, "")
	url := serverNamed(t, f.agent.last(t), SamMcpServerName)["url"].(string)
	if status := callMcp(t, url); status != http.StatusOK || f.host.SamToolsProxyPort() == 0 {
		t.Fatal("control: listener must answer before suspend")
	}

	f.host.Suspend()

	if f.host.SamToolsProxyPort() != 0 || f.host.AgentUsesSamToolsProxy() {
		t.Fatal("suspended host still reports a SAM tools listener")
	}
	if _, err := http.Post(url, "application/json", strings.NewReader(`{}`)); err == nil {
		t.Fatal("listener still answers after suspend")
	}
}

// The relay guard reads the port while holding the server-wide session-host lock; an agent start can
// hold samTools.mu for a whole container inspection. The getter must not wait for it.
func TestSamToolsProxy_PortGetterDoesNotWaitForAStart(t *testing.T) {
	f := newSamToolsFixture(t, nil)
	f.start(t, "")
	want := f.host.SamToolsProxyPort()
	f.host.samTools.mu.Lock()
	defer f.host.samTools.mu.Unlock()
	got := make(chan int, 1)
	go func() { got <- f.host.SamToolsProxyPort() }()
	select {
	case port := <-got:
		if port != want || port == 0 {
			t.Fatalf("port = %d, want %d", port, want)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("SamToolsProxyPort blocked on the start lock")
	}
}

func (f *samToolsFixture) assertDirectConfig(t *testing.T) {
	t.Helper()
	sam := serverNamed(t, f.agent.last(t), SamMcpServerName)
	if sam["url"] != f.endpoint.URL+"/mcp" {
		t.Fatalf("fallback URL = %v, want the direct endpoint", sam["url"])
	}
	if got := headerValues(sam); len(got) != 1 || got[0] != "Authorization: Bearer fixture-sam-token" {
		t.Fatal("fallback agent did not get its direct credential")
	}
	if f.host.AgentUsesSamToolsProxy() {
		t.Fatal("fallback agent reported as proxied")
	}
}

func (f *samToolsFixture) assertFallbackReported(t *testing.T, reason string) {
	t.Helper()
	var warns []lifecycleReport
	for _, r := range f.reporter.reports {
		if r.level == "warn" && strings.Contains(r.message, "SAM tools proxy unavailable") {
			warns = append(warns, r)
		}
	}
	if len(warns) != 1 || warns[0].context["reason"] != reason || warns[0].context["runtime"] != "devcontainer" ||
		warns[0].context["sessionId"] != "chat-sam-tools" || warns[0].context["outcome"] != "direct" {
		t.Fatalf("fallback reports = %+v, want one warning with reason %q", warns, reason)
	}
}

// Not every start proxies: a disabled switch and a chat without SAM tools both keep today's config
// and open no listener.
func TestSamToolsProxy_DisabledOrNoSamEntryOpensNothing(t *testing.T) {
	t.Run("disabled", func(t *testing.T) {
		f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = false })
		f.start(t, "")
		if f.host.AgentUsesSamToolsProxy() || f.host.SamToolsProxyPort() != 0 {
			t.Fatal("disabled proxy opened a listener")
		}
		if serverNamed(t, f.agent.last(t), SamMcpServerName)["url"] != f.endpoint.URL+"/mcp" {
			t.Fatal("disabled proxy changed the SAM tools URL")
		}
		for _, r := range f.reporter.reports {
			if strings.Contains(r.message, "SAM tools proxy") {
				t.Fatalf("disabled proxy reported a fallback: %+v", r)
			}
		}
	})
	t.Run("no SAM entry", func(t *testing.T) {
		f := newSamToolsFixture(t, nil)
		f.host.SetMcpServers([]McpServerEntry{{Name: "custom-tools", URL: "https://custom.example/mcp"}})
		f.start(t, "")
		if f.host.AgentUsesSamToolsProxy() || f.host.SamToolsProxyPort() != 0 {
			t.Fatal("chat without SAM tools opened a listener")
		}
	})
}

// A restart whose listener cannot be confirmed must not inherit the previous start's proxied state:
// the new process gets the direct configuration and is reported as not proxied.
func TestSamToolsProxy_RestartThatFallsBackIsNotReportedAsProxied(t *testing.T) {
	f := newSamToolsFixture(t, nil)
	f.start(t, "")
	if !f.host.AgentUsesSamToolsProxy() {
		t.Fatal("control: first start must be proxied")
	}
	first := serverNamed(t, f.agent.last(t), SamMcpServerName)["url"].(string)

	// Between the two starts the chat's SAM endpoint became one the proxy refuses (a reason only the
	// operator can cause, so it still falls back rather than withholding).
	plain := strings.Replace(f.endpoint.URL, "https://", "http://", 1) + "/mcp"
	f.host.mu.Lock()
	f.host.stopCurrentAgentLocked()
	f.host.mu.Unlock()
	f.host.SetMcpServers([]McpServerEntry{{Name: SamMcpServerName, URL: plain, Token: "fixture-sam-token"}})
	f.start(t, "fixture-session")

	if f.host.AgentUsesSamToolsProxy() {
		t.Fatal("fallback restart still reported as proxied")
	}
	if serverNamed(t, f.agent.last(t), SamMcpServerName)["url"] != plain {
		t.Fatal("fallback restart did not get the direct configuration")
	}
	if _, err := http.Post(first, "application/json", strings.NewReader(`{}`)); err == nil {
		t.Fatal("the earlier listener still answers after a restart that fell back")
	}
}

// On a person's own Linux machine the machine service holds the token and the listener, and
// delivers SAM's entry as a local address with a stand-in. The slot's agent opens nothing, but the
// coding agent is proxied as on a rented VM: the address, SAM_MCP_URL, and a renewal that restarts
// nothing. It presents the chat's stand-in, which the listener on a Mac checks; SAM refuses it. A loopback control plane with a real token (local development) stays
// direct: see the "disabled" case of TestSamToolsProxy_DisabledOrNoSamEntryOpensNothing.
func TestSamToolsProxy_AnEntryAlreadyProxiedOutsideThisAgentIsUsedAsItIs(t *testing.T) {
	f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = false })
	local := "http://127.0.0.1:41234/mcp"
	f.host.SetMcpServers([]McpServerEntry{
		{Name: SamMcpServerName, URL: local, Token: SamToolsStandInPrefix + "abc"},
		{Name: "custom-tools", URL: "https://custom.example/mcp", Token: "third-party"},
	})
	f.start(t, "")
	entry := serverNamed(t, f.agent.last(t), SamMcpServerName)
	if raw, _ := json.Marshal(entry); entry["url"] != local || !strings.Contains(string(raw), "Bearer "+SamToolsStandInPrefix+"abc") {
		t.Fatalf("SAM entry the agent got: %s", raw)
	}
	if raw, _ := json.Marshal(serverNamed(t, f.agent.last(t), "custom-tools")); !strings.Contains(string(raw), "Bearer third-party") {
		t.Fatalf("another entry changed: %s", raw)
	}
	if !f.host.AgentUsesSamToolsProxy() || f.host.SamToolsProxyPort() != 0 {
		t.Fatal("the agent must count as proxied, with no listener of this process")
	}
	if !slices.Contains(f.lastStartup(t).envVars, SamToolsURLEnvVar+"="+local) {
		t.Fatalf("%s not set to the local address", SamToolsURLEnvVar)
	}
	// Shell commands (a webhook claim) present the stand-in to that listener too.
	if !slices.Contains(f.lastStartup(t).envVars, SamToolsLocalTokenEnvVar+"="+SamToolsStandInPrefix+"abc") {
		t.Fatalf("%s not set to the stand-in", SamToolsLocalTokenEnvVar)
	}
}
