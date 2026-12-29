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

// The renewal pass never presents an Instant chat's stand-in to SAM, so it records no refusal for
// it. A chat holding a real token in the same container is still checked. The own-machine stand-in,
// which must be presented, is covered in workspace_mcp_token_held_outside_test.go.
func TestSamMcpTokenRenewal_SkipsAnInstantInternalEntry(t *testing.T) {
	h := newMcpRenewalHarness(t, "mcp-a")
	h.cp.answer(notDueReply(mcpRenewalEpoch.Add(24*time.Hour), 3600))
	instantKey := mcpRenewalWorkspace + ":instant"
	h.s.registerSessionMcpServers(mcpRenewalWorkspace, "instant", heldOutsideEntries(internalSamToolsURL))

	h.pass(0)
	h.pass(25 * time.Hour)

	if h.cp.requestCount() != 2 {
		t.Fatalf("requests = %d, want the direct chat's two checks", h.cp.requestCount())
	}
	for _, request := range h.cp.requests {
		if request.body["mcpToken"] != "mcp-a" {
			t.Fatal("a renewal request did not carry the direct chat's token")
		}
	}
	h.s.mcpTokenRenewal.mu.Lock()
	state := h.s.mcpTokenRenewal.state[instantKey]
	h.s.mcpTokenRenewal.mu.Unlock()
	if state.refused || state.unavailable || state.reported || state.failures != 0 {
		t.Fatalf("the Instant chat's renewal state is %+v, want nothing recorded", state)
	}
}
