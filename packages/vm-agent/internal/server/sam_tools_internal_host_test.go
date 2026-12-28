package server

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
)

// An Instant chat's SAM entry is http://sam-tools.internal/s/<id>/mcp with a stand-in
// (acp.SamMcpEntryIsInternalHost). It is the only non-loopback plain-http MCP address accepted.

const internalSamToolsURL = "http://sam-tools.internal/s/agent-session-1/mcp"

func TestNormalizeMcpServers_AcceptsOnlyTheExactInternalHost(t *testing.T) {
	if _, err := normalizeMcpServers([]acp.McpServerEntry{
		{URL: internalSamToolsURL, Token: acp.SamToolsStandInPrefix + "internal", Name: acp.SamMcpServerName},
	}); err != nil {
		t.Fatalf("internal SAM tools address refused: %v", err)
	}
	for _, url := range []string{
		"http://evil.example/mcp",
		"http://10.0.0.1/mcp",
		"http://sam-tools.internal.evil.example/s/agent-session-1/mcp",
		"http://evil-sam-tools.internal/s/agent-session-1/mcp",
		"http://sam-tools.internal:8080/s/agent-session-1/mcp",
		"http://user@sam-tools.internal/s/agent-session-1/mcp",
		"http://sam-tools.internal/mcp",
		"http://localhost/mcp", // loopback still needs an explicit port
	} {
		if _, err := normalizeMcpServers([]acp.McpServerEntry{{URL: url, Token: "t"}}); err == nil {
			t.Errorf("%q accepted", url)
		}
	}
	// Loopback with a port and https keep working.
	if _, err := normalizeMcpServers([]acp.McpServerEntry{
		{URL: "http://127.0.0.1:41234/mcp"}, {URL: "https://api.example.com/mcp"},
	}); err != nil {
		t.Fatalf("existing addresses refused: %v", err)
	}
}

func TestAgentCapabilities_AdvertiseSamToolsLocalAddress(t *testing.T) {
	s, _ := newMcpTestServer(t)
	if got := s.agentCapabilities()["samToolsLocalAddress"]; got != true {
		t.Fatalf("samToolsLocalAddress = %v, want true", got)
	}
}

// A restart's rotation never sends an Instant chat's stand-in to SAM.
func TestSamMcpTokenRotation_SkipsAnInstantInternalEntry(t *testing.T) {
	current := generationTestToken(t, generationTestWorkspace, "workspace", "gen-b", time.Hour)
	s, _, finish, cp := newGenerationServer(t, "stopped", current)
	t.Cleanup(func() { finish(errors.New("test complete")) })
	s.sessionMcpServers[generationTestWorkspace+":instant"] = heldOutsideEntries(internalSamToolsURL)
	s.sessionMcpServers[generationTestWorkspace+":direct"] = []acp.McpServerEntry{
		{URL: "https://api.example.com/mcp", Token: "old-1", Name: acp.SamMcpServerName},
	}
	cp.respond = func(int, string) (int, string) { return http.StatusOK, `{"token":"new-1"}` }

	s.rotateWorkspaceSamMcpTokens(generationTestWorkspace, current)

	requests := cp.rotationRequests()
	if len(requests) != 1 || requests[0].mcpToken != "old-1" {
		t.Fatalf("rotation requests %+v, want only the direct chat's", requests)
	}
	if got := s.sessionMcpServers[generationTestWorkspace+":instant"][0]; got.Token != heldOutsideStandIn || got.URL != internalSamToolsURL {
		t.Fatalf("the Instant entry became %+v", got)
	}
}
