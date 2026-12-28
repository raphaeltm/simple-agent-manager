package acp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/samtools"
)

// From the choice of an agent on: the agent key comes from the callback, in the exact shape the
// Worker's own test pins (apps/api/tests/unit/runtime-always-proxy.test.ts reads the same file).
func TestAIRoute_StartsFromTheAgentKeyTheWorkerReturns(t *testing.T) {
	data, err := os.ReadFile("../../../../tests/fixtures/agent-key-sam-ai-proxy-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var answers map[string]json.RawMessage
	if err := json.Unmarshal(data, &answers); err != nil {
		t.Fatal(err)
	}
	for _, h := range aiHarnesses {
		t.Run(h.agentType, func(t *testing.T) {
			f := newAIRouteFixture(t, nil)
			f.host.config.HTTPClient = f.cp.Client()
			f.cp.agentKey = strings.ReplaceAll(string(answers[h.agentType]), "https://api.example.com", f.cp.URL)
			if !strings.Contains(f.cp.agentKey, f.cp.URL) {
				t.Fatal("control: the shared answer has no address for this agent")
			}
			f.host.SelectAgent(context.Background(), h.agentType)
			if f.host.Status() != HostReady {
				t.Fatalf("status = %s, want ready", f.host.Status())
			}
			if strings.Contains(f.agentView(t), fixtureCallbackToken) {
				t.Fatal("the agent process was given the workspace credential")
			}
			f.assertRouted(t, h)
		})
	}
}

// assertRouted: the newest agent process holds the stand-in, and its address reaches the model.
func (f *aiRouteFixture) assertRouted(t *testing.T, h aiHarness) string {
	t.Helper()
	env := f.lastStartup(t).envVars
	if envValue(env, h.keyEnv) != samtools.AIStandInKey {
		t.Fatal("the agent's key is not the stand-in")
	}
	base := envValue(env, h.baseEnv)
	if status, body := callAI(t, http.DefaultClient, base, h.callPath, samtools.AIStandInKey); status != http.StatusOK || body != "model reply" {
		t.Fatalf("call through the local address = %d %q, want the model's reply", status, body)
	}
	return base
}

// A replaced agent process (here a workspace credential rotation, the same path as a crash
// restart) gets a working route again, never the credential the first start replaced.
func TestAIRoute_RestartedAgentIsRoutedAgain(t *testing.T) {
	for _, h := range aiHarnesses {
		t.Run(h.agentType, func(t *testing.T) {
			f := newAIRouteFixture(t, nil)
			if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
				t.Fatal(err)
			}
			f.assertRouted(t, h)
			f.cp.accept("fixture-rotated-token")
			f.host.SetCallbackToken("fixture-rotated-token")
			if !f.host.RestartAgentProcessForCredentialRotation() {
				t.Fatal("no agent process was running")
			}
			waitFor(t, 8*time.Second, func() bool { return f.startCount() == 2 && f.host.Status() == HostReady })
			if view := f.agentView(t); strings.Contains(view, "fixture-rotated-token") || strings.Contains(view, fixtureCallbackToken) {
				t.Fatal("the replacement process was given the workspace credential")
			}
			f.assertRouted(t, h)
		})
	}
}

// An agent that ended for good leaves no way to spend behind for what it started in the container.
func TestAIRoute_ClosesWhenTheAgentCrashesForGood(t *testing.T) {
	h := aiHarnesses[0]
	f := newAIRouteFixture(t, nil)
	if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
		t.Fatal(err)
	}
	base := f.assertRouted(t, h)
	f.host.mu.RLock()
	process := f.host.process
	f.host.mu.RUnlock()
	_ = process.Stop() // exits at once after starting: SAM does not restart it
	waitFor(t, 8*time.Second, func() bool { return f.host.Status() == HostError })
	if status, _ := callAI(t, http.DefaultClient, base, h.callPath, samtools.AIStandInKey); status != http.StatusServiceUnavailable {
		t.Fatalf("status %d after the agent ended, want 503", status)
	}
}

// Two overlapping selections can start one agent over another with no stop between them. The first
// one's route must not stay open next to an agent on its person's own key.
func TestAIRoute_ClosesWhenAnotherAgentStartsWithoutAStop(t *testing.T) {
	h := aiHarnesses[0]
	f := newAIRouteFixture(t, nil)
	if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
		t.Fatal(err)
	}
	base := f.assertRouted(t, h)
	if err := f.startAgentAs("openai-codex", &agentCredential{credential: "own-key", credentialKind: "api-key"}); err != nil {
		t.Fatal(err)
	}
	if status, _ := callAI(t, http.DefaultClient, base, h.callPath, samtools.AIStandInKey); status != http.StatusServiceUnavailable {
		t.Fatalf("status %d after the other agent started, want 503", status)
	}
}

// A start can fail after its route opened (here the process cannot be started). Nothing may keep
// spending through it: the agent it was opened for never ran.
func TestAIRoute_ClosesWhenTheStartFails(t *testing.T) {
	h := aiHarnesses[0]
	f := newAIRouteFixture(t, nil)
	var base string
	f.host.config.StartProcess = func(startup *agentStartup) (agentProcess, error) {
		base = envValue(startup.envVars, h.baseEnv)
		if status, _ := callAI(t, http.DefaultClient, base, h.callPath, samtools.AIStandInKey); status != http.StatusOK {
			t.Errorf("control: status %d while starting, want 200", status)
		}
		return nil, errors.New("fixture: no process")
	}
	if err := f.host.startSelectedAgent(context.Background(), h.agentType, f.samAICredential(h), nil, "", false); err == nil {
		t.Fatal("the start succeeded without a process")
	}
	if status, _ := callAI(t, http.DefaultClient, base, h.callPath, samtools.AIStandInKey); status != http.StatusServiceUnavailable {
		t.Fatalf("status %d after the failed start, want 503", status)
	}
}

// Every Codex chat of a workspace writes the same ~/.codex/config.toml, so the file names the chat
// that started last. Each process carries its own addresses in CODEX_CONFIG, which wins (proven
// against the shipped adapter in session_host_ai_route_shipped_test.go).
func TestAIRoute_CodexChatsSharingAWorkspaceKeepTheirOwnAddresses(t *testing.T) {
	h := aiHarnesses[1]
	first, second := newAIRouteFixture(t, nil), newAIRouteFixture(t, nil) // both write second's file
	for _, f := range []*aiRouteFixture{first, second} {
		if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
			t.Fatal(err)
		}
	}
	for name, f := range map[string]*aiRouteFixture{"first": first, "second": second} {
		env := f.lastStartup(t).envVars
		base := envValue(env, h.baseEnv)
		var config struct {
			ModelProvider  string `json:"model_provider"`
			ModelProviders map[string]struct {
				BaseURL string `json:"base_url"`
				EnvKey  string `json:"env_key"`
				WireAPI string `json:"wire_api"`
			} `json:"model_providers"`
			McpServers map[string]struct {
				URL string `json:"url"`
			} `json:"mcp_servers"`
		}
		if err := json.Unmarshal([]byte(envValue(env, "CODEX_CONFIG")), &config); err != nil {
			t.Fatal(err)
		}
		provider := config.ModelProviders[config.ModelProvider]
		if provider.BaseURL != base || provider.EnvKey != h.keyEnv || provider.WireAPI != "responses" {
			t.Errorf("%s chat: provider %+v, want its own address %s", name, provider, base)
		}
		if want := strings.TrimSuffix(base, h.basePath) + "/mcp"; config.McpServers[SamMcpServerName].URL != want {
			t.Errorf("%s chat: SAM tools at %q, want %q", name, config.McpServers[SamMcpServerName].URL, want)
		}
	}
}

// HTTP_PROXY in a devcontainer must not capture calls to the container's own loopback, and the
// exemptions already there must survive: the variables set for the agent replace the container's.
func TestAIRoute_LocalCallsBypassAConfiguredProxy(t *testing.T) {
	for _, tc := range []struct {
		name, container string // the container's NO_PROXY and no_proxy, one per line
		env             []string
		want            string
	}{
		{"none configured", "", nil, "127.0.0.1,localhost"},
		{"container exemptions kept", ".corp.example,10.0.0.0/8\n.lower.example", nil, ".corp.example,10.0.0.0/8,.lower.example,127.0.0.1,localhost"},
		{"start's own exemptions kept", "", []string{"KEEP=1", "NO_PROXY=a.example, localhost", "no_proxy=b.example"}, "a.example,localhost,b.example,127.0.0.1"},
		{"this start's list replaces the container's", "wide.example\nlower.example", []string{"KEEP=1", "NO_PROXY=a.example"}, "a.example,lower.example,127.0.0.1,localhost"},
		{"everything already exempt", "*", nil, "*"},
		{"a * among others is not widened", "corp.example,*", nil, "corp.example,*,127.0.0.1,localhost"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newAIRouteFixture(t, nil)
			t.Setenv("FAKE_NO_PROXY", tc.container)
			if err := f.startAgentAs("claude-code", f.samAICredential(aiHarnesses[0])); err != nil {
				t.Fatal(err)
			}
			env := f.lastStartup(t).envVars
			if tc.env != nil {
				env = f.host.withLocalRoutesUnproxied(context.Background(), "container-1", tc.env)
				if !slices.Contains(env, "KEEP=1") {
					t.Fatal("another variable was lost")
				}
			}
			for _, name := range []string{"NO_PROXY", "no_proxy"} {
				if got := envValue(env, name); got != tc.want {
					t.Errorf("%s = %q, want %q", name, got, tc.want)
				}
			}
		})
	}
	t.Run("an agent without local routes keeps its variables", func(t *testing.T) {
		f := newAIRouteFixture(t, func(c *SamToolsConfig) { c.Enabled = false })
		if err := f.startAgentAs("claude-code", &agentCredential{credential: "own-key", credentialKind: "api-key"}); err != nil {
			t.Fatal(err)
		}
		if got := envValue(f.lastStartup(t).envVars, "NO_PROXY"); got != "" {
			t.Fatalf("NO_PROXY = %q, want it untouched", got)
		}
	})
}
