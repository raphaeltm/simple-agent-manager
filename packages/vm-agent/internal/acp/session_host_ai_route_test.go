package acp

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

const fixtureCallbackToken = "fixture-workspace-callback-token"

// aiControlPlane stands in for SAM's API: like the real one, it answers an AI call only for the
// current workspace credential, whichever header a caller puts it in.
type aiControlPlane struct {
	*httptest.Server
	mu    sync.Mutex
	token string
	paths []string
}

func newAIControlPlane(t *testing.T) *aiControlPlane {
	t.Helper()
	cp := &aiControlPlane{token: fixtureCallbackToken}
	cp.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cp.mu.Lock()
		defer cp.mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer "+cp.token && r.Header.Get("X-Api-Key") != cp.token {
			http.Error(w, "Invalid or expired token", http.StatusUnauthorized)
			return
		}
		cp.paths = append(cp.paths, r.URL.Path)
		_, _ = io.WriteString(w, "model reply")
	}))
	t.Cleanup(cp.Close)
	return cp
}

func (cp *aiControlPlane) accept(token string) {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	cp.token = token
}

type aiHarness struct {
	agentType, provider, basePath, callPath string
	baseEnv, keyEnv                         string
}

// aiHarnesses is every harness with a SAM AI proxy entry (proxyEnvDescriptors).
var aiHarnesses = []aiHarness{
	{agentType: "claude-code", provider: "anthropic-proxy", basePath: "/ai/anthropic", callPath: "/v1/messages",
		baseEnv: "ANTHROPIC_BASE_URL", keyEnv: "ANTHROPIC_AUTH_TOKEN"},
	{agentType: "openai-codex", provider: "openai-proxy", basePath: "/ai/v1", callPath: "/responses",
		baseEnv: "OPENAI_BASE_URL", keyEnv: "OPENAI_API_KEY"},
}

type aiRouteFixture struct {
	*samToolsFixture
	cp         *aiControlPlane
	configPath string
}

func newAIRouteFixture(t *testing.T, cfg func(*SamToolsConfig)) *aiRouteFixture {
	t.Helper()
	cp := newAIControlPlane(t)
	f := &aiRouteFixture{cp: cp, configPath: filepath.Join(t.TempDir(), "config.toml")}
	f.samToolsFixture = newSamToolsFixture(t, func(c *SamToolsConfig) {
		c.AIRoute = true
		c.Proxy.Transport = cp.Client().Transport
		if cfg != nil {
			cfg(c)
		}
	})
	installStatefulFakeDocker(t, t.TempDir(), f.configPath)
	f.host.config.ControlPlaneURL = cp.URL
	f.host.SetCallbackToken(fixtureCallbackToken)
	return f
}

// samAICredential is what the agent-key callback returns in SAM AI proxy mode.
func (f *aiRouteFixture) samAICredential(h aiHarness) *agentCredential {
	return &agentCredential{credential: "__platform_proxy__", credentialKind: "api-key", inferenceConfig: &inferenceConfig{
		Provider: h.provider, BaseURL: f.cp.URL + h.basePath, Model: "fixture-model", APIKeySource: "callback-token"}}
}

// startAgentAs drives the production start.
func (f *aiRouteFixture) startAgentAs(agentType string, cred *agentCredential) error {
	f.host.agentType = agentType
	return f.host.startSelectedAgent(context.Background(), agentType, cred, &agentSettingsPayload{}, "", false)
}

// agentView is everything the start hands the agent process: its environment, command line and
// configuration file.
func (f *aiRouteFixture) agentView(t *testing.T) string {
	t.Helper()
	startup := f.lastStartup(t)
	config, err := os.ReadFile(f.configPath)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return strings.Join(append(append([]string{startup.info.command}, startup.info.args...), startup.envVars...), "\n") + "\n" + string(config)
}

func callAI(t *testing.T, client *http.Client, base, path, key string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, base+path, strings.NewReader("{}"))
	req.Header.Set("Authorization", "Bearer "+key)
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("AI call: %v", err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(body)
}

func (f *aiRouteFixture) aiReports(outcome string) []lifecycleReport {
	var out []lifecycleReport
	for _, r := range f.reporter.reports {
		if (r.message == aiRouteDirectReport || r.message == aiRouteRefusedReport) && r.context["outcome"] == outcome {
			out = append(out, r)
		}
	}
	return out
}

// The whole point, for every harness: nothing the agent process is given holds the workspace
// credential; what it holds instead is refused by SAM; and the same call through its configured
// address gets a model reply.
func TestAIRoute_AgentHoldsOnlyAStandInAndItsCallsStillReachTheModel(t *testing.T) {
	for _, h := range aiHarnesses {
		t.Run(h.agentType, func(t *testing.T) {
			f := newAIRouteFixture(t, nil)
			if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
				t.Fatalf("start: %v", err)
			}
			if strings.Contains(f.agentView(t), fixtureCallbackToken) {
				t.Fatal("the agent process was given the workspace credential")
			}
			env := f.lastStartup(t).envVars
			base, key := envValue(env, h.baseEnv), envValue(env, h.keyEnv)
			if key != samtools.AIStandInKey || !strings.HasPrefix(base, "http://127.0.0.1:") || !strings.HasSuffix(base, h.basePath) {
				t.Fatalf("agent got base %q and a key that is the stand-in: %v", base, key == samtools.AIStandInKey)
			}
			if h.agentType == "openai-codex" && !strings.Contains(f.agentView(t), `base_url = "`+base+`"`) {
				t.Fatal("Codex's config.toml does not name the local address")
			}

			// Attack: the stand-in used directly against SAM.
			if status, _ := callAI(t, f.cp.Client(), f.cp.URL+h.basePath, h.callPath, key); status != http.StatusUnauthorized {
				t.Fatalf("SAM answered %d to the stand-in, want 401", status)
			}
			// Owner path: the same call through the agent's own address.
			if status, body := callAI(t, http.DefaultClient, base, h.callPath, key); status != http.StatusOK || body != "model reply" {
				t.Fatalf("call through the local address = %d %q, want the model's reply", status, body)
			}
			if n := len(f.aiReports("direct")) + len(f.aiReports("refused")); n != 0 {
				t.Fatalf("a routed start stored %d records of a missing route", n)
			}
			if f.host.SamToolsProxyPort() != urlPort(t, base) {
				t.Fatal("the relay guard does not know the port the AI route listens on")
			}
		})
	}
}

// A renewed or rotated workspace credential is used from the next call on, by the same process.
func TestAIRoute_RenewedCredentialNeedsNoAgentRestart(t *testing.T) {
	h := aiHarnesses[0]
	f := newAIRouteFixture(t, nil)
	if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
		t.Fatal(err)
	}
	base := envValue(f.lastStartup(t).envVars, h.baseEnv)
	f.cp.accept("fixture-renewed-token")
	if status, _ := callAI(t, http.DefaultClient, base, h.callPath, "x"); status != http.StatusUnauthorized {
		t.Fatalf("control: status %d before the renewal was delivered, want 401", status)
	}
	f.host.SetCallbackToken("fixture-renewed-token")
	if status, _ := callAI(t, http.DefaultClient, base, h.callPath, "x"); status != http.StatusOK {
		t.Fatalf("status %d after the renewal, want 200", status)
	}
	if f.startCount() != 1 {
		t.Fatalf("%d agent processes, want the first one still running", f.startCount())
	}
}

// The two local routes are switched separately, and either alone opens the listener.
func TestAIRoute_WorksWithTheSamToolsRouteOff(t *testing.T) {
	h := aiHarnesses[0]
	f := newAIRouteFixture(t, func(c *SamToolsConfig) { c.Enabled = false })
	if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
		t.Fatal(err)
	}
	base := envValue(f.lastStartup(t).envVars, h.baseEnv)
	if status, _ := callAI(t, http.DefaultClient, base, h.callPath, "x"); status != http.StatusOK {
		t.Fatalf("AI call = %d, want 200", status)
	}
	if status := callMcp(t, strings.TrimSuffix(base, h.basePath)+"/mcp"); status != http.StatusServiceUnavailable {
		t.Fatalf("SAM tools answered %d on a listener opened for AI calls alone, want 503", status)
	}
	if f.host.AgentUsesSamToolsProxy() {
		t.Fatal("the agent is reported as using the SAM tools route, which is off")
	}
}

// assertRefused: no agent process, the reason stored once, and an error for the chat that says what
// to change without carrying a credential.
func (f *aiRouteFixture) assertRefused(t *testing.T, err error, reason, advice string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), "("+reason+")") || !strings.Contains(err.Error(), advice) {
		t.Fatalf("start error = %v, want reason %q and advice %q", err, reason, advice)
	}
	if strings.Contains(err.Error(), fixtureCallbackToken) {
		t.Fatal("the error shows the workspace credential")
	}
	if f.startCount() != 0 {
		t.Fatal("an agent process was started without a route to its model")
	}
	refused := f.aiReports("refused")
	if len(refused) != 1 || refused[0].level != "warn" || refused[0].context["reason"] != reason {
		t.Fatalf("stored refusals = %+v, want one with reason %q", refused, reason)
	}
	if n := len(f.aiReports("direct")); n != 0 {
		t.Fatal("a refused start was also recorded as direct")
	}
	if f.host.SamToolsProxyPort() != 0 {
		t.Fatal("a refused start left a listener open in the container")
	}
	if f.host.Status() == HostReady {
		t.Fatal("the chat is reported ready")
	}
}

// No failure hands the credential over: each refuses the start under its own reason.
func TestAIRoute_EveryFailureRefusesTheStart(t *testing.T) {
	h := aiHarnesses[0]
	for _, tc := range []struct {
		name, reason, advice string
		cfg                  func(*SamToolsConfig)
		prepare              func(*aiRouteFixture, *agentCredential)
	}{
		{name: "every port taken", reason: samToolsFallbackListenerFailed, advice: "start a new chat", cfg: func(c *SamToolsConfig) {
			c.Proxy.Listen = func(string, int) (net.Listener, error) { return nil, errors.New("listen: address already in use") }
		}},
		{name: "container stopped", reason: samToolsFallbackNamespaceUnresolved, advice: "start a new chat", cfg: func(c *SamToolsConfig) {
			c.Inspector = func(context.Context, string) (int, error) { return 0, nil }
		}},
		{name: "container keeps changing", reason: samToolsFallbackContainerChanged, advice: "start a new chat", cfg: func(c *SamToolsConfig) {
			c.Proxy.Listen = func(string, int) (net.Listener, error) { return nil, samtools.ErrNamespaceChanged }
		}},
		{name: "listener not configured", reason: samToolsFallbackNotConfigured, advice: "new machine", cfg: func(c *SamToolsConfig) { c.Inspector = nil }},
		{name: "own namespace unreadable", reason: samToolsFallbackNotConfigured, advice: "new machine", cfg: func(c *SamToolsConfig) { c.HostNamespaceID = "" }},
		{name: "plain http control plane", reason: aiRouteEndpointNotHTTPS, advice: "base domain", prepare: func(f *aiRouteFixture, c *agentCredential) {
			c.inferenceConfig.BaseURL = strings.Replace(c.inferenceConfig.BaseURL, "https://", "http://", 1)
		}},
		{name: "address outside the control plane", reason: aiRouteEndpointNotSAM, advice: "base domain", prepare: func(f *aiRouteFixture, c *agentCredential) {
			c.inferenceConfig.BaseURL = "https://elsewhere.example/ai/anthropic"
		}},
		{name: "no workspace credential", reason: aiRouteCallbackTokenMissing, advice: "new machine", prepare: func(f *aiRouteFixture, c *agentCredential) {
			f.host.renewedCallbackToken.Store("")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newAIRouteFixture(t, tc.cfg)
			cred := f.samAICredential(h)
			if tc.prepare != nil {
				tc.prepare(f, cred)
			}
			f.assertRefused(t, f.startAgentAs(h.agentType, cred), tc.reason, tc.advice)
		})
	}
}

// The start decides AI first and SAM tools second, on one listener. A container that ends in between
// would leave the agent calling an address nobody serves.
func TestAIRoute_ContainerEndingMidStartIsRefused(t *testing.T) {
	h := aiHarnesses[0]
	inspections := 0
	f := newAIRouteFixture(t, func(c *SamToolsConfig) {
		c.Inspector = func(context.Context, string) (int, error) {
			if inspections++; inspections > 2 { // resolve + confirm of the AI route's open succeed
				return 0, nil
			}
			return os.Getpid(), nil
		}
	})
	f.assertRefused(t, f.startAgentAs(h.agentType, f.samAICredential(h)), aiRouteListenerClosed, "start a new chat")
	if inspections < 3 {
		t.Fatal("control: the SAM tools decision never ran")
	}
}

// Emergency configuration (rule 69): the switch restores the earlier behaviour and nothing else,
// and every such start is countable.
func TestAIRoute_SwitchedOffHandsTheKeyOverAndRecordsIt(t *testing.T) {
	for _, h := range aiHarnesses {
		t.Run(h.agentType, func(t *testing.T) {
			f := newAIRouteFixture(t, func(c *SamToolsConfig) { c.AIRoute = false })
			if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
				t.Fatal(err)
			}
			env := f.lastStartup(t).envVars
			if envValue(env, h.baseEnv) != f.cp.URL+h.basePath || envValue(env, h.keyEnv) != fixtureCallbackToken {
				t.Fatal("the switch did not restore the direct configuration")
			}
			if !f.host.AgentUsesSamToolsProxy() {
				t.Fatal("the AI switch also turned the SAM tools route off")
			}
			if status, _ := callAI(t, http.DefaultClient, strings.TrimSuffix(*f.host.samTools.agentURL.Load(), "/mcp")+h.basePath, h.callPath, "x"); status != http.StatusServiceUnavailable {
				t.Fatalf("the listener answered an AI call with %d although the route is off, want 503", status)
			}
			direct := f.aiReports("direct")
			if len(direct) != 1 || direct[0].level != "warn" || direct[0].context["reason"] != aiRouteSwitchedOff {
				t.Fatalf("direct records = %+v, want one with reason %q", direct, aiRouteSwitchedOff)
			}
		})
	}
}

// Without a devcontainer the coding agent runs as this process's user; those runtimes are separate
// slices. They keep working, and are countable too.
func TestAIRoute_StandaloneStartIsRecordedAsNotCovered(t *testing.T) {
	h := aiHarnesses[0]
	f := newAIRouteFixture(t, nil)
	f.host.config.ContainerResolver = nil
	if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
		t.Fatal(err)
	}
	if envValue(f.lastStartup(t).envVars, h.keyEnv) != fixtureCallbackToken {
		t.Fatal("a standalone start lost its AI key")
	}
	direct := f.aiReports("direct")
	if len(direct) != 1 || direct[0].context["reason"] != aiRouteRuntimeNotCovered || direct[0].context["runtime"] != "standalone" {
		t.Fatalf("direct records = %+v, want one with reason %q", direct, aiRouteRuntimeNotCovered)
	}
}

// Control: a person's own key and subscription start exactly the same with the route on as with it
// off, and cannot be stopped by a listener that fails.
func TestAIRoute_OtherProviderModesAreUnchanged(t *testing.T) {
	broken := func(c *SamToolsConfig) {
		c.Enabled = false
		c.Proxy.Listen = func(string, int) (net.Listener, error) { return nil, errors.New("no listener") }
	}
	for _, tc := range []struct {
		name, agentType, keyEnv string
		cred                    func(base string) *agentCredential
	}{
		{"own key, Claude Code", "claude-code", "ANTHROPIC_API_KEY", func(string) *agentCredential {
			return &agentCredential{credential: "own-key", credentialKind: "api-key"}
		}},
		{"subscription, Claude Code", "claude-code", "CLAUDE_CODE_OAUTH_TOKEN", func(string) *agentCredential {
			return &agentCredential{credential: "own-key", credentialKind: "oauth-token"}
		}},
		{"own key, Codex", "openai-codex", "OPENAI_API_KEY", func(string) *agentCredential {
			return &agentCredential{credential: "own-key", credentialKind: "api-key"}
		}},
		{"subscription, Codex", "openai-codex", "", func(string) *agentCredential {
			return &agentCredential{credential: "{}", credentialKind: "oauth-token"}
		}},
		{"own key at a custom address, Claude Code", "claude-code", "ANTHROPIC_API_KEY", func(base string) *agentCredential {
			return &agentCredential{credential: "own-key", credentialKind: "api-key", inferenceConfig: &inferenceConfig{
				Provider: "anthropic-passthrough", BaseURL: base + "/ai/proxy/{wstoken}/anthropic", APIKeySource: "callback-token"}}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			views := map[bool]string{}
			for _, on := range []bool{true, false} {
				f := newAIRouteFixture(t, func(c *SamToolsConfig) { broken(c); c.AIRoute = on })
				if err := f.startAgentAs(tc.agentType, tc.cred("https://api.example.test")); err != nil {
					t.Fatalf("route on=%v: %v", on, err)
				}
				// Each fixture's servers have their own ports, which Codex's configuration names.
				views[on] = strings.NewReplacer(f.endpoint.URL, "sam-tools", f.cp.URL, "sam-api").Replace(f.agentView(t))
				if tc.keyEnv != "" && envValue(f.lastStartup(t).envVars, tc.keyEnv) == "" {
					t.Fatalf("control: %s is not set", tc.keyEnv)
				}
				if f.host.SamToolsProxyPort() != 0 || len(f.aiReports("direct"))+len(f.aiReports("refused")) != 0 {
					t.Fatal("a mode that is not SAM's AI proxy touched the AI route")
				}
			}
			if views[true] != views[false] {
				t.Fatal("the agent process is configured differently with the route on")
			}
		})
	}
}

// An agent switched away from SAM's AI proxy must not keep spending through the old route.
func TestAIRoute_ClosesForAChatThatChangesProvider(t *testing.T) {
	h := aiHarnesses[0]
	f := newAIRouteFixture(t, nil)
	if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
		t.Fatal(err)
	}
	base := envValue(f.lastStartup(t).envVars, h.baseEnv)
	if status, _ := callAI(t, http.DefaultClient, base, h.callPath, "x"); status != http.StatusOK {
		t.Fatalf("control: status %d, want 200", status)
	}
	f.host.mu.Lock()
	f.host.stopCurrentAgentLocked()
	f.host.mu.Unlock()
	if err := f.startAgentAs(h.agentType, &agentCredential{credential: "own-key", credentialKind: "api-key"}); err != nil {
		t.Fatal(err)
	}
	if status, _ := callAI(t, http.DefaultClient, base, h.callPath, "x"); status != http.StatusServiceUnavailable {
		t.Fatalf("status %d after the change, want 503", status)
	}
	f.host.Stop()
	client := &http.Client{Timeout: 2 * time.Second}
	if res, err := client.Post(base+h.callPath, "application/json", strings.NewReader("{}")); err == nil {
		res.Body.Close()
		t.Fatal("the listener still answers after the chat's host stopped")
	}
}
