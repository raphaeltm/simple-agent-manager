package acp

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

// An Instant (Cloudflare container) chat: the standalone agent and the coding agent share one
// container, so SAM keeps the chat's token outside it and delivers an internal address with a
// stand-in (apps/api/src/services/sam-tools-internal-address.ts).

const instantSamToolsURL = "http://sam-tools.internal/s/agent-session-1/mcp"

func TestIsSamToolsInternalURL_AcceptsOnlyTheExactHost(t *testing.T) {
	for raw, want := range map[string]bool{
		instantSamToolsURL:             true,
		" " + instantSamToolsURL + " ": true,
		"http://sam-tools.internal/s/agent-session-1/mcp/webhook-claims/c1": true,
		"https://sam-tools.internal/s/agent-session-1/mcp":                  false, // not intercepted at our compatibility date
		"http://sam-tools.internal.example.com/s/agent-session-1/mcp":       false,
		"http://evil-sam-tools.internal/s/agent-session-1/mcp":              false,
		"http://x.sam-tools.internal/s/agent-session-1/mcp":                 false,
		"http://sam-tools.internal:8080/s/agent-session-1/mcp":              false,
		"http://user@sam-tools.internal/s/agent-session-1/mcp":              false,
		"http://sam-tools.internal/mcp":                                     false, // no session segment
		"http://SAM-TOOLS.internal/s/agent-session-1/mcp":                   false,
		"http://api.example.com/mcp":                                        false,
		"http://10.0.0.1/s/agent-session-1/mcp":                             false,
		"":                                                                  false,
	} {
		if got := IsSamToolsInternalURL(raw); got != want {
			t.Errorf("%q: %v, want %v", raw, got, want)
		}
	}
}

func TestSamMcpEntryIsInternalHost_NeedsTheStandIn(t *testing.T) {
	entry := McpServerEntry{Name: SamMcpServerName, URL: instantSamToolsURL, Token: SamToolsStandInPrefix + "internal"}
	if !SamMcpEntryIsInternalHost(entry) || !SamMcpEntryIsLocal(entry) {
		t.Fatal("an Instant entry with a stand-in must count as a local SAM tools entry")
	}
	if SamMcpEntryLocalPort(entry) != 0 {
		t.Fatal("an Instant entry names no listener port of this agent")
	}
	entry.Token = "a-real-token"
	if SamMcpEntryIsInternalHost(entry) || SamMcpEntryIsLocal(entry) {
		t.Fatal("an entry carrying a real token is not a held-outside entry")
	}
}

// Through the real start path of a standalone agent (no devcontainer, no listener of its own): the
// coding agent gets the internal address with no token, SAM_MCP_URL names it, the stand-in appears
// nowhere in what the agent receives, and the address is exempt from a configured HTTP proxy.
func TestSamToolsProxy_InstantInternalAddressReachesTheAgentWithoutAToken(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://proxy.example:3128")
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "")
	f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = false })
	f.host.config.ContainerResolver = nil // standalone: the agent runs in this container
	standIn := SamToolsStandInPrefix + "internal"
	f.host.SetMcpServers([]McpServerEntry{
		{Name: SamMcpServerName, URL: instantSamToolsURL, Token: standIn},
		{Name: "custom-tools", URL: "https://custom.example/mcp", Token: "third-party"},
	})
	f.start(t, "")

	servers := f.agent.last(t)
	entry := serverNamed(t, servers, SamMcpServerName)
	if raw, _ := json.Marshal(servers); entry["url"] != instantSamToolsURL || strings.Contains(string(raw), standIn) {
		t.Fatalf("MCP servers the agent got: %s", raw)
	}
	if raw, _ := json.Marshal(serverNamed(t, servers, "custom-tools")); !strings.Contains(string(raw), "Bearer third-party") {
		t.Fatalf("another entry changed: %s", raw)
	}
	if !f.host.AgentUsesSamToolsProxy() || f.host.SamToolsProxyPort() != 0 {
		t.Fatal("the agent must count as holding no SAM tools token, with no listener of this process")
	}
	startup := f.lastStartup(t)
	if startup.containerID != "" {
		t.Fatalf("fixture is not standalone: container %q", startup.containerID)
	}
	if !slices.Contains(startup.envVars, SamToolsURLEnvVar+"="+instantSamToolsURL) {
		t.Fatalf("%s not set to the internal address", SamToolsURLEnvVar)
	}
	if slices.ContainsFunc(startup.envVars, func(kv string) bool { return strings.HasPrefix(kv, SamToolsLocalTokenEnvVar+"=") }) {
		t.Fatalf("%s set for an Instant chat, whose address checks no stand-in", SamToolsLocalTokenEnvVar)
	}
	exempt := map[string]bool{"NO_PROXY": false, "no_proxy": false}
	for _, kv := range startup.envVars {
		if strings.Contains(kv, standIn) {
			t.Fatal("the stand-in reached the agent's environment")
		}
		name, value, _ := strings.Cut(kv, "=")
		if _, ok := exempt[name]; ok {
			exempt[name] = slices.Contains(strings.Split(value, ","), SamToolsInternalHost)
		}
	}
	if !exempt["NO_PROXY"] || !exempt["no_proxy"] {
		t.Fatalf("%s is not exempt from the configured proxy: %v", SamToolsInternalHost, exempt)
	}
}

// The exemption is added to what the agent would have had, and names only the address the agent calls:
// the internal host in an Instant chat, loopback for a loopback stand-in entry (own Linux).
func TestSamToolsProxy_HostExemptionKeepsConfiguredOnesAndNamesTheCalledHost(t *testing.T) {
	loopback := "http://127.0.0.1:41234/mcp"
	for name, tc := range map[string]struct{ url, upper, lower, project, want string }{
		"adds to both spellings":   {instantSamToolsURL, "a.example", "b.example, a.example", "", "a.example,b.example," + SamToolsInternalHost},
		"project's own value wins": {instantSamToolsURL, "a.example", "b.example", "c.example", "c.example,b.example," + SamToolsInternalHost},
		"wildcard stays alone":     {instantSamToolsURL, "*", "", "", "*"},
		"loopback entry":           {loopback, "a.example", "", "", "a.example,127.0.0.1,localhost"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("NO_PROXY", tc.upper)
			t.Setenv("no_proxy", tc.lower)
			f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = false })
			f.host.config.ContainerResolver = nil
			if tc.project != "" {
				f.host.config.RuntimeAssetsProvider = func(context.Context) (RuntimeAssets, error) {
					return RuntimeAssets{EnvVars: []RuntimeEnvVar{{Key: "NO_PROXY", Value: tc.project}}}, nil
				}
			}
			f.host.SetMcpServers([]McpServerEntry{{Name: SamMcpServerName, URL: tc.url, Token: SamToolsStandInPrefix + "abc"}})
			f.start(t, "")
			env := f.lastStartup(t).envVars
			if !slices.Contains(env, SamToolsURLEnvVar+"="+tc.url) {
				t.Fatal("the agent did not start with the local SAM tools address")
			}
			var got []string
			for _, kv := range env {
				if name, value, _ := strings.Cut(kv, "="); strings.EqualFold(name, "NO_PROXY") {
					got = append(got, value)
				}
			}
			want := []string{tc.want, tc.want}
			if tc.want == "" {
				want = nil // the agent inherits this process's own
			}
			if !slices.Equal(got, want) {
				t.Fatalf("proxy exemptions set for the agent: %q, want %q", got, want)
			}
		})
	}
}
