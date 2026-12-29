package acp

import (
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

// Control: a loopback stand-in entry (own Linux) keeps its exemptions without the internal host.
func TestSamToolsProxy_LoopbackEntryDoesNotExemptTheInternalHost(t *testing.T) {
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "")
	f := newSamToolsFixture(t, func(c *SamToolsConfig) { c.Enabled = false })
	f.host.config.ContainerResolver = nil
	f.host.SetMcpServers([]McpServerEntry{
		{Name: SamMcpServerName, URL: "http://127.0.0.1:41234/mcp", Token: SamToolsStandInPrefix + "abc"},
	})
	f.start(t, "")
	for _, kv := range f.lastStartup(t).envVars {
		if name, value, _ := strings.Cut(kv, "="); name == "NO_PROXY" {
			if slices.Contains(strings.Split(value, ","), SamToolsInternalHost) || !slices.Contains(strings.Split(value, ","), "127.0.0.1") {
				t.Fatalf("NO_PROXY=%q", value)
			}
			return
		}
	}
	t.Fatal("NO_PROXY not set for a local entry")
}
