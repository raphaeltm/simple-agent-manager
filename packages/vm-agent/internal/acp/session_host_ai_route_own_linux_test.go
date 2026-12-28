package acp

import (
	"context"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/samtools"
)

// machineSamToolsURL is the listener the machine service holds for the chat's SAM tools; SAM's entry
// names it with a stand-in in place of the token (internal/machine/sam_tools.go).
const machineSamToolsURL = "http://127.0.0.1:47011/mcp"

// newOwnLinuxSlotFixture is a standalone start as an own Linux slot configures it
// (server.samToolsConfig): the machine service holds SAM tools and delivers SAM's entry as a stand-in
// at its own local address, the route here is off for SAM tools, and no container is inspected. The listener opens with the production listen path, on this process's own
// loopback. Codex's configuration is written to this process's home, as in a slot.
func newOwnLinuxSlotFixture(t *testing.T, cfg func(*SamToolsConfig)) *aiRouteFixture {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	f := newAIRouteFixture(t, func(c *SamToolsConfig) {
		c.Enabled = false
		c.OwnNetwork = true
		c.Proxy.Listen = nil
		c.Inspector = nil
		c.HostNamespaceID = ""
		if cfg != nil {
			cfg(c)
		}
	})
	f.host.config.ContainerResolver = nil
	// A slot verifies the Codex runtime in place (ProcessLauncher); this fixture launches no process.
	f.host.config.VerifyCodexRuntime = func(context.Context, agentCommandInfo) error { return nil }
	f.configPath = filepath.Join(home, ".codex", "config.toml")
	f.host.SetMcpServers([]McpServerEntry{
		{Name: SamMcpServerName, URL: machineSamToolsURL, Token: SamToolsStandInPrefix + "fixture"},
		{Name: "custom-tools", URL: "https://custom.example/mcp", Token: "fixture-custom-token"},
	})
	return f
}

// On an own Linux slot the coding agent gets the same local route as on a rented VM: a stand-in SAM
// refuses, a loopback address that reaches the model, and nothing it is given holds the workspace
// credential.
func TestAIRoute_OwnLinuxSlotAgentHoldsOnlyAStandIn(t *testing.T) {
	for _, h := range aiHarnesses {
		t.Run(h.agentType, func(t *testing.T) {
			f := newOwnLinuxSlotFixture(t, nil)
			if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
				t.Fatalf("start: %v", err)
			}
			view := f.agentView(t)
			if strings.Contains(view, fixtureCallbackToken) {
				t.Fatal("the agent process was given the workspace credential")
			}
			env := f.lastStartup(t).envVars
			base, key := envValue(env, h.baseEnv), envValue(env, h.keyEnv)
			if key != samtools.AIStandInKey || !strings.HasPrefix(base, "http://127.0.0.1:") || !strings.HasSuffix(base, h.basePath) {
				t.Fatalf("agent got base %q and a key that is the stand-in: %v", base, key == samtools.AIStandInKey)
			}
			if h.agentType == "openai-codex" && !strings.Contains(view, `base_url = "`+base+`"`) {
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
			if status := callMcp(t, strings.TrimSuffix(base, h.basePath)+"/mcp"); status != http.StatusServiceUnavailable {
				t.Fatalf("SAM tools answered %d on a slot listener opened for AI calls alone, want 503", status)
			}
			if got := envValue(env, SamToolsURLEnvVar); got != machineSamToolsURL {
				t.Fatalf("%s = %q, want the machine service's SAM tools address", SamToolsURLEnvVar, got)
			}
			if strings.Contains(view, SamToolsStandInPrefix) {
				t.Fatal("the agent was given the machine service's SAM tools stand-in")
			}
		})
	}
}

// A restart of the coding agent keeps the listener (and its address); stopping the host closes it.
func TestAIRoute_OwnLinuxSlotListenerOutlivesARestartAndClosesWithTheHost(t *testing.T) {
	h := aiHarnesses[0]
	f := newOwnLinuxSlotFixture(t, nil)
	if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
		t.Fatal(err)
	}
	first := envValue(f.lastStartup(t).envVars, h.baseEnv)
	if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
		t.Fatal(err)
	}
	if second := envValue(f.lastStartup(t).envVars, h.baseEnv); second != first {
		t.Fatalf("restart moved the route from %q to %q", first, second)
	}
	f.host.Stop()
	if f.host.SamToolsProxyPort() != 0 {
		t.Fatal("the listener survived the host")
	}
	req, _ := http.NewRequest(http.MethodPost, first+h.callPath, strings.NewReader("{}"))
	if res, err := http.DefaultClient.Do(req); err == nil {
		res.Body.Close()
		t.Fatalf("the closed route still answered %d", res.StatusCode)
	}
}

// A slot listener that cannot open refuses the start, as on a rented VM.
func TestAIRoute_OwnLinuxSlotWithoutAListenerRefusesTheStart(t *testing.T) {
	h := aiHarnesses[0]
	f := newOwnLinuxSlotFixture(t, func(c *SamToolsConfig) { c.Proxy.Transport = nil })
	err := f.startAgentAs(h.agentType, f.samAICredential(h))
	f.assertRefused(t, err, samToolsFallbackNotConfigured, "Start a new chat on a new machine.")
	if refused := f.aiReports("refused"); refused[0].context["runtime"] != "standalone" {
		t.Fatalf("refusal runtime = %v, want standalone", refused[0].context["runtime"])
	}
}

// A listener that cannot open on the slot's loopback (every port taken, the loopback address gone)
// refuses the start too.
func TestAIRoute_OwnLinuxSlotListenerFailureRefusesTheStart(t *testing.T) {
	h := aiHarnesses[0]
	f := newOwnLinuxSlotFixture(t, func(c *SamToolsConfig) {
		c.Proxy.Listen = func(string, int) (net.Listener, error) { return nil, errors.New("no free port") }
	})
	err := f.startAgentAs(h.agentType, f.samAICredential(h))
	f.assertRefused(t, err, samToolsFallbackListenerFailed, "start a new chat")
	if refused := f.aiReports("refused"); refused[0].context["runtime"] != "standalone" {
		t.Fatalf("refusal runtime = %v, want standalone", refused[0].context["runtime"])
	}
}

// The temporary switch also covers own Linux slots, and its records say which runtime they came from.
func TestAIRoute_OwnLinuxSlotSwitchedOffIsRecordedAsStandalone(t *testing.T) {
	h := aiHarnesses[0]
	f := newOwnLinuxSlotFixture(t, func(c *SamToolsConfig) { c.AIRoute = false })
	if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
		t.Fatal(err)
	}
	if envValue(f.lastStartup(t).envVars, h.keyEnv) != fixtureCallbackToken {
		t.Fatal("the switch did not restore the direct configuration")
	}
	direct := f.aiReports("direct")
	if len(direct) != 1 || direct[0].context["reason"] != aiRouteSwitchedOff || direct[0].context["runtime"] != "standalone" {
		t.Fatalf("direct records = %+v, want one switched_off from standalone", direct)
	}
	if f.host.SamToolsProxyPort() != 0 {
		t.Fatal("a switched-off start opened a listener")
	}
}

// A chat that switches from SAM's AI proxy to the person's own key on the next start keeps its SAM
// tools configuration, and the AI listener closes: nothing it starts uses it. Both SAM tools
// deliveries an own Linux slot can have: the machine service's local stand-in, and the direct entry
// of a slot an earlier machine service started.
func TestAIRoute_OwnLinuxSlotListenerClosesWhenTheChatLeavesSamAIProxy(t *testing.T) {
	for _, tc := range []struct {
		name    string
		entry   McpServerEntry
		wantURL string
	}{
		{"machine service holds SAM tools", McpServerEntry{Name: SamMcpServerName, URL: machineSamToolsURL, Token: SamToolsStandInPrefix + "fixture"}, machineSamToolsURL},
		{"direct SAM tools entry", McpServerEntry{Name: SamMcpServerName, URL: "https://api.example.com/mcp", Token: "fixture-sam-token"}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := aiHarnesses[0]
			f := newOwnLinuxSlotFixture(t, nil)
			f.host.SetMcpServers([]McpServerEntry{tc.entry})
			if err := f.startAgentAs(h.agentType, f.samAICredential(h)); err != nil {
				t.Fatal(err)
			}
			if f.host.SamToolsProxyPort() == 0 {
				t.Fatal("control: the SAM AI proxy start opened no listener")
			}
			own := &agentCredential{credential: "fixture-own-key", credentialKind: "api-key"}
			if err := f.startAgentAs(h.agentType, own); err != nil {
				t.Fatal(err)
			}
			env := f.lastStartup(t).envVars
			if envValue(env, "ANTHROPIC_API_KEY") != "fixture-own-key" {
				t.Fatal("the own-key start lost its key")
			}
			if got := envValue(env, SamToolsURLEnvVar); got != tc.wantURL {
				t.Fatalf("%s = %q after the switch, want %q", SamToolsURLEnvVar, got, tc.wantURL)
			}
			if f.host.SamToolsProxyPort() != 0 {
				t.Fatal("the AI listener stayed open for a chat that no longer uses it")
			}
		})
	}
}
