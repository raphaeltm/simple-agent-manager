package acp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/workspace/vm-agent/internal/samtools"
)

// ownKeyHarnesses is every harness that can run on a person's own key at a custom address, which SAM
// adds on its side. The fake control plane accepts any path: SAM's API does not serve Codex's
// /responses on that route yet (tasks/backlog/2026-12-28-codex-own-key-custom-address.md), so the
// Codex row proves the route, not a working model call.
var ownKeyHarnesses = []aiHarness{
	{agentType: "claude-code", provider: "anthropic-passthrough", basePath: "/ai/proxy/{wstoken}/anthropic", callPath: "/v1/messages",
		baseEnv: "ANTHROPIC_BASE_URL", keyEnv: "ANTHROPIC_API_KEY"},
	{agentType: "openai-codex", provider: "openai-passthrough", basePath: "/ai/proxy/{wstoken}/openai/v1", callPath: "/responses",
		baseEnv: "OPENAI_BASE_URL", keyEnv: "OPENAI_API_KEY"},
}

const (
	refreshEnv      = "CODEX_REFRESH_TOKEN_URL_OVERRIDE"
	fixtureSignIn   = `{"tokens":{"refresh_token":"fixture-own-refresh"}}`
	fixtureRenewal  = `{"grant_type":"refresh_token","refresh_token":"fixture-own-refresh"}`
	renewedSignIn   = `{"access_token":"fixture-renewed-sign-in"}`
	codexSignInPath = "/api/auth/codex-refresh"
)

// addressControlPlane stands in for the two parts of SAM's API that read the workspace credential from
// the address: the path of an own-key model call, the query of a Codex renewal.
type addressControlPlane struct {
	*httptest.Server
	mu    sync.Mutex
	token string
	calls []*http.Request
	body  string
}

func newAddressControlPlane(t *testing.T) *addressControlPlane {
	cp := &addressControlPlane{token: fixtureCallbackToken}
	cp.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		cp.mu.Lock()
		defer cp.mu.Unlock()
		reply := ""
		switch {
		case r.URL.Path == codexSignInPath && r.URL.Query().Get("token") == cp.token:
			reply = renewedSignIn
		case strings.HasPrefix(r.URL.Path, "/ai/proxy/"+cp.token+"/"):
			reply = "model reply"
		default:
			http.Error(w, "Invalid or expired token", http.StatusUnauthorized)
			return
		}
		cp.calls, cp.body = append(cp.calls, r), string(body)
		_, _ = io.WriteString(w, reply)
	}))
	t.Cleanup(cp.Close)
	return cp
}

func (cp *addressControlPlane) accept(token string) {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	cp.token = token
}

func (cp *addressControlPlane) last(t *testing.T) *http.Request {
	t.Helper()
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.calls) == 0 {
		t.Fatal("no call reached SAM")
	}
	return cp.calls[len(cp.calls)-1]
}

// ownSignIn is one start on a person's own sign-in that needs the workspace credential.
type ownSignIn struct {
	name, agentType string
	use             aiRouteUse
	cred            func(api string) *agentCredential
	// address is the agent's address for the call, from its environment; reply is SAM's answer.
	address func(env []string) string
	reply   string
	// keyEnv is the variable that holds the agent's AI key, "" for a subscription.
	keyEnv string
}

func ownSignIns() []ownSignIn {
	out := []ownSignIn{{
		name: "subscription, Codex", agentType: "openai-codex", use: aiRouteCodexRenewal, reply: renewedSignIn,
		cred: func(string) *agentCredential {
			return &agentCredential{credential: fixtureSignIn, credentialKind: "oauth-token"}
		},
		address: func(env []string) string { return envValue(env, refreshEnv) },
	}}
	for _, h := range ownKeyHarnesses {
		out = append(out, ownSignIn{
			name: "own key at a custom address, " + h.agentType, agentType: h.agentType, use: aiRouteOwnKey, reply: "model reply", keyEnv: h.keyEnv,
			cred: func(api string) *agentCredential {
				return &agentCredential{credential: "__sam_proxy__", credentialKind: "api-key", inferenceConfig: &inferenceConfig{
					Provider: h.provider, BaseURL: api + h.basePath, Model: "fixture-model", APIKeySource: "callback-token"}}
			},
			address: func(env []string) string { return envValue(env, h.baseEnv) + h.callPath },
		})
	}
	return out
}

type ownSignInFixture struct {
	*aiRouteFixture
	sam *addressControlPlane
}

func newOwnSignInFixture(t *testing.T, cfg func(*SamToolsConfig)) *ownSignInFixture {
	t.Helper()
	sam := newAddressControlPlane(t)
	f := newAIRouteFixture(t, func(c *SamToolsConfig) {
		c.Proxy.Transport = sam.Client().Transport
		if cfg != nil {
			cfg(c)
		}
	})
	f.host.config.ControlPlaneURL = sam.URL
	return &ownSignInFixture{f, sam}
}

func (f *ownSignInFixture) start(t *testing.T, s ownSignIn) []string {
	t.Helper()
	if err := f.startAgentAs(s.agentType, s.cred(f.sam.URL)); err != nil {
		t.Fatalf("start: %v", err)
	}
	return f.lastStartup(t).envVars
}

func postJSON(t *testing.T, client *http.Client, address string) (int, string) {
	t.Helper()
	res, err := client.Post(address, "application/json", strings.NewReader(fixtureRenewal))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(body)
}

func (f *ownSignInFixture) records(message string) []lifecycleReport {
	var out []lifecycleReport
	for _, r := range f.reporter.reports {
		if r.message == message {
			out = append(out, r)
		}
	}
	return out
}

// The agent process holds no workspace credential, and its call still reaches SAM with it, also after
// the credential was renewed.
func TestAIRoute_OwnSignInsHoldNoWorkspaceCredential(t *testing.T) {
	for _, s := range ownSignIns() {
		t.Run(s.name, func(t *testing.T) {
			f := newOwnSignInFixture(t, nil)
			env := f.start(t, s)
			if strings.Contains(f.agentView(t), fixtureCallbackToken) {
				t.Fatal("the agent process was given the workspace credential")
			}
			address := s.address(env)
			if !strings.HasPrefix(address, "http://127.0.0.1:") {
				t.Fatalf("the agent calls %s, want its local address", address)
			}
			if s.keyEnv != "" && envValue(env, s.keyEnv) != samtools.OwnKeyStandInKey {
				t.Fatalf("%s = %q, want the own-key stand-in", s.keyEnv, envValue(env, s.keyEnv))
			}
			if status, body := postJSON(t, http.DefaultClient, address); status != http.StatusOK || body != s.reply {
				t.Fatalf("call through the local address = %d %q, want %q", status, body, s.reply)
			}
			if f.sam.body != fixtureRenewal {
				t.Fatal("the call's body did not arrive unchanged")
			}
			f.sam.accept("fixture-renewed-token")
			f.host.SetCallbackToken("fixture-renewed-token")
			if status, _ := postJSON(t, http.DefaultClient, address); status != http.StatusOK || f.startCount() != 1 {
				t.Fatalf("after a renewal: status %d with %d agent processes, want 200 with one", status, f.startCount())
			}
			if n := len(f.records(s.use.directReport())); n != 0 {
				t.Fatalf("a routed start stored %d records of a missing route", n)
			}
			if f.host.SamToolsProxyPort() != urlPort(t, address) || !strings.Contains(envValue(env, "NO_PROXY"), "127.0.0.1") {
				t.Fatal("the relay guard or the proxy exemption does not know the address")
			}
		})
	}
}

// The route a start opened serves that use only, and closes with the agent.
func TestAIRoute_OwnSignInRoutesServeTheirOwnUseOnly(t *testing.T) {
	signIns := ownSignIns()
	f := newOwnSignInFixture(t, nil)
	refresh := signIns[0].address(f.start(t, signIns[0]))
	origin := strings.TrimSuffix(refresh, samtools.CodexRefreshPath)
	if status, body := postJSON(t, http.DefaultClient, origin+"/ai/v1/responses"); status != http.StatusServiceUnavailable || !strings.Contains(body, "does not use SAM's AI proxy") {
		t.Fatalf("a renewal route answered a model call with %d %q, want 503", status, body)
	}
	f.start(t, signIns[1])
	if status, body := postJSON(t, http.DefaultClient, refresh); status != http.StatusServiceUnavailable || !strings.Contains(body, "does not renew a Codex sign-in") {
		t.Fatalf("a model route answered a renewal with %d %q, want 503", status, body)
	}
	f.start(t, signIns[0])
	if status, _ := postJSON(t, http.DefaultClient, refresh); status != http.StatusOK {
		t.Fatalf("control: renewal = %d, want 200", status)
	}
	f.host.mu.Lock()
	f.host.stopCurrentAgentLocked()
	f.host.mu.Unlock()
	if status, _ := postJSON(t, http.DefaultClient, refresh); status != http.StatusServiceUnavailable {
		t.Fatalf("renewal = %d with no agent running, want 503", status)
	}
}

// Temporary (rule 42): until production shows how often a listener cannot be opened, these chats start
// as they did before the route, and each such start stores its reason. Refusing them instead is
// tracked by tasks/backlog/2026-12-28-sam-tools-proxy-fail-closed.md; this is not the intended contract.
func TestAIRoute_OwnSignInsTemporarilyFallBack_PendingFailClosed(t *testing.T) {
	for _, s := range ownSignIns() {
		for _, tc := range []struct {
			reason  string
			cfg     func(*SamToolsConfig)
			prepare func(*ownSignInFixture)
		}{
			{reason: samToolsFallbackListenerFailed, cfg: func(c *SamToolsConfig) {
				c.Proxy.Listen = func(string, int) (net.Listener, error) { return nil, errors.New("listen: address already in use") }
			}},
			{reason: samToolsFallbackNamespaceUnresolved, cfg: func(c *SamToolsConfig) {
				c.Inspector = func(context.Context, string) (int, error) { return 0, nil }
			}},
			{reason: samToolsFallbackContainerChanged, cfg: func(c *SamToolsConfig) {
				c.Proxy.Listen = func(string, int) (net.Listener, error) { return nil, samtools.ErrNamespaceChanged }
			}},
			{reason: samToolsFallbackNotConfigured, cfg: func(c *SamToolsConfig) { c.Inspector = nil }},
			{reason: aiRouteEndpointNotHTTPS, prepare: func(f *ownSignInFixture) {
				f.sam.URL = "http://api.example.test"
				f.host.config.ControlPlaneURL = f.sam.URL
			}},
			{reason: aiRouteSwitchedOff, cfg: func(c *SamToolsConfig) { c.AIRoute = false }},
		} {
			t.Run(s.name+", "+tc.reason, func(t *testing.T) {
				f := newOwnSignInFixture(t, tc.cfg)
				f.host.SetMcpServers(nil)
				if tc.prepare != nil {
					tc.prepare(f)
				}
				f.assertFellBack(t, s, f.start(t, s), tc.reason, "warn", "devcontainer")
			})
		}
	}
}

// A fallback after a routed start: SAM tools keep the listener they share with the route, at the same
// address, and it no longer answers for the sign-in. Without SAM tools nothing uses it, so it closes.
// The fallback itself is temporary: tasks/backlog/2026-12-28-sam-tools-proxy-fail-closed.md.
func TestAIRoute_FallbackKeepsTheListenerOnlyForSamTools(t *testing.T) {
	for _, s := range ownSignIns() {
		for _, samTools := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s, SAM tools %v", s.name, samTools), func(t *testing.T) {
				f := newOwnSignInFixture(t, nil)
				if !samTools {
					f.host.SetMcpServers(nil)
				}
				address := s.address(f.start(t, s))
				port := f.host.SamToolsProxyPort()
				if port == 0 || port != urlPort(t, address) {
					t.Fatal("control: the first start is not routed")
				}
				f.sam.URL = "http://api.example.test"
				f.host.config.ControlPlaneURL = f.sam.URL
				f.start(t, s)
				if n := len(f.records(s.use.directReport())); n != 1 {
					t.Fatalf("%d records of the fallback, want 1", n)
				}
				if f.host.AgentUsesSamToolsProxy() != samTools {
					t.Fatalf("SAM tools through the listener = %v, want %v", !samTools, samTools)
				}
				if !samTools {
					if f.host.SamToolsProxyPort() != 0 {
						t.Fatal("a listener nothing uses is still open")
					}
					return
				}
				if f.host.SamToolsProxyPort() != port {
					t.Fatal("SAM tools lost the listener they were using")
				}
				if status, _ := postJSON(t, http.DefaultClient, address); status != http.StatusServiceUnavailable {
					t.Fatalf("the closed route answered %d, want 503", status)
				}
			})
		}
	}
}

func (f *ownSignInFixture) assertFellBack(t *testing.T, s ownSignIn, env []string, reason, level, runtime string) {
	t.Helper()
	if address := s.address(env); !strings.HasPrefix(address, f.sam.URL+"/") || !strings.Contains(address, fixtureCallbackToken) {
		t.Fatal("the chat did not start as it did before the route")
	}
	records := f.records(s.use.directReport())
	if len(records) != 1 || records[0].level != level || records[0].context["reason"] != reason ||
		records[0].context["outcome"] != "direct" || records[0].context["runtime"] != runtime {
		t.Fatalf("stored records = %+v, want one %s with reason %q", records, level, reason)
	}
	if len(f.aiReports("refused")) != 0 || f.host.SamToolsProxyPort() != 0 {
		t.Fatal("the start was also recorded as refused, or left a listener open")
	}
	if detail, _ := records[0].context["detail"].(string); strings.Contains(detail, fixtureCallbackToken) {
		t.Fatal("the stored record shows the workspace credential")
	}
}

// An own key's address on another host never gets the workspace credential, and a start without one has
// nothing to call SAM with: neither goes ahead.
func TestAIRoute_OwnKeyIsNeverSentElsewhere(t *testing.T) {
	for _, s := range ownSignIns()[1:] {
		t.Run(s.name, func(t *testing.T) {
			f := newOwnSignInFixture(t, nil)
			cred := s.cred("https://elsewhere.example")
			f.assertRefused(t, f.startAgentAs(s.agentType, cred), aiRouteEndpointNotSAM, "base domain")
			if n := len(f.records(s.use.directReport())); n != 0 {
				t.Fatal("a refused start was also recorded as direct")
			}

			f = newOwnSignInFixture(t, nil)
			f.host.renewedCallbackToken.Store("")
			f.assertRefused(t, f.startAgentAs(s.agentType, s.cred(f.sam.URL)), aiRouteCallbackTokenMissing, "new machine")
			if n := len(f.records(aiRouteOwnKeyRefuseReport)); n != 1 {
				t.Fatalf("%d own-key refusals stored, want 1", n)
			}
			if n := len(f.records(s.use.directReport())); n != 0 {
				t.Fatal("a refused start was also recorded as direct")
			}
		})
	}
}

// Without a devcontainer these are separate slices, as for SAM AI proxy mode.
func TestAIRoute_OwnSignInsStandaloneIsRecordedAsNotCovered(t *testing.T) {
	t.Setenv("CODEX_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	for _, s := range ownSignIns() {
		t.Run(s.name, func(t *testing.T) {
			f := newOwnSignInFixture(t, nil)
			f.host.config.ContainerResolver = nil
			// SAM's own Codex runtime runs in a container only; standalone Codex is the stock adapter.
			f.host.config.RuntimeAssetsProvider = func(context.Context) (RuntimeAssets, error) {
				return RuntimeAssets{EnvVars: []RuntimeEnvVar{{Key: codexC2CandidateEnv, Value: "0"}}}, nil
			}
			f.assertFellBack(t, s, f.start(t, s), aiRouteRuntimeNotCovered, "info", "standalone")
		})
	}
}

// Another start in SAM AI proxy mode still refuses: the fallback above must not spread to it.
func TestAIRoute_FallbackDoesNotReachSamAIProxyMode(t *testing.T) {
	h := aiHarnesses[0]
	f := newAIRouteFixture(t, func(c *SamToolsConfig) {
		c.Proxy.Listen = func(string, int) (net.Listener, error) { return nil, errors.New("no listener") }
	})
	f.assertRefused(t, f.startAgentAs(h.agentType, f.samAICredential(h)), samToolsFallbackListenerFailed, "start a new chat")
}
