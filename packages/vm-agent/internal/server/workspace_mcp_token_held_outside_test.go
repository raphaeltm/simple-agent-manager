package server

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
)

// On a person's own Linux machine the machine service keeps a chat's SAM token and gives this agent
// a local address and a stand-in (internal/machine/sam_tools.go). These tests drive the agent's own
// rotation and renewal passes with such an entry.

const heldOutsideStandIn = "sam-slot-stand-in.abc"

func heldOutsideEntries(url string) []acp.McpServerEntry {
	return []acp.McpServerEntry{
		{URL: url, Token: heldOutsideStandIn, Name: acp.SamMcpServerName},
		{URL: "https://other.example.test/mcp", Token: "third-party", Name: "other"},
	}
}

// A restart's rotation leaves a stand-in alone (the machine service rotated the real token before
// the restart reached this agent), and still rotates a chat that holds its token itself.
func TestSamMcpTokenRotation_SkipsATokenHeldOutsideThisAgent(t *testing.T) {
	current := generationTestToken(t, generationTestWorkspace, "workspace", "gen-b", time.Hour)
	s, _, finish, cp := newGenerationServer(t, "stopped", current)
	t.Cleanup(func() { finish(errors.New("test complete")) })
	s.sessionMcpServers[generationTestWorkspace+":held"] = heldOutsideEntries("http://127.0.0.1:41234/mcp")
	s.sessionMcpServers[generationTestWorkspace+":direct"] = []acp.McpServerEntry{
		{URL: "https://api.example.com/mcp", Token: "old-1", Name: acp.SamMcpServerName},
	}
	cp.respond = func(int, string) (int, string) { return http.StatusOK, `{"token":"new-1"}` }

	s.rotateWorkspaceSamMcpTokens(generationTestWorkspace, current)

	requests := cp.rotationRequests()
	if len(requests) != 1 || requests[0].mcpToken != "old-1" {
		t.Fatalf("rotation requests %+v, want only the direct chat's", requests)
	}
	if got := s.sessionMcpServers[generationTestWorkspace+":held"][0]; got.Token != heldOutsideStandIn || got.URL != "http://127.0.0.1:41234/mcp" {
		t.Fatalf("the stand-in entry became %+v", got)
	}
	if got := s.sessionMcpServers[generationTestWorkspace+":direct"][0].Token; got != "new-1" {
		t.Fatalf("the direct chat's token = %q, want it rotated", got)
	}
}

func TestSamMcpEntryIsLocal(t *testing.T) {
	for url, want := range map[string]bool{
		"http://127.0.0.1:41234/mcp":   true,
		"http://localhost:41234/mcp":   true,
		" http://127.0.0.1:1/mcp ":     true,
		"https://127.0.0.1:41234/mcp":  false, // SAM's own endpoints are https, a listener's are not
		"https://api.example.com/mcp":  false,
		"http://api.example.com/mcp":   false,
		"http://127.0.0.2:41234/mcp":   false,
		"http://127.0.0.1.example/mcp": false,
		"http://127.0.0.1/mcp":         false, // a listener's address always names its port
		"":                             false,
	} {
		if got := acp.SamMcpEntryIsLocal(acp.McpServerEntry{URL: url, Token: heldOutsideStandIn}); got != want {
			t.Errorf("%q: %v, want %v", url, got, want)
		}
		// A control plane on a loopback address (local development) delivers a real token.
		if acp.SamMcpEntryIsLocal(acp.McpServerEntry{URL: url, Token: "a-real-token"}) {
			t.Errorf("%q with a real token counted as a local listener", url)
		}
	}
}

// When the broker renews the real token outside this agent it answers with the stand-in the agent
// already holds. Nothing is installed and the idle agent is not restarted: it already uses the
// renewed token through the listener. The next check waits for the hint and presents the stand-in.
func TestSamMcpTokenRenewal_ATokenRenewedOutsideThisAgentRestartsNothing(t *testing.T) {
	h := newMcpRenewalHarness(t, heldOutsideStandIn)
	h.s.sessionHostMu.Lock()
	h.s.sessionMcpServers[mcpRenewalWorkspace+":"+mcpRenewalSession] = heldOutsideEntries("http://127.0.0.1:41234/mcp")
	h.s.sessionHostMu.Unlock()
	previousExpiry := mcpRenewalEpoch.Add(6 * time.Hour)
	h.cp.answer(renewedReply(heldOutsideStandIn, previousExpiry), notDueReply(previousExpiry.Add(18*time.Hour), 3600))

	h.pass(0)
	if h.cp.requestCount() != 1 || h.cp.requests[0].body["mcpToken"] != heldOutsideStandIn {
		t.Fatalf("requests = %d", h.cp.requestCount())
	}
	if h.host.restartCount() != 0 {
		t.Fatalf("restarts = %d, want none", h.host.restartCount())
	}
	if got := h.installedToken(); got != heldOutsideStandIn {
		t.Fatalf("installed token = %q", got)
	}
	state := h.state()
	if state.token != heldOutsideStandIn || !state.expiresAt.Equal(previousExpiry.Add(18*time.Hour)) || state.reported {
		t.Fatalf("state after the renewal: token kept %v, expiresAt %v, reported %v", state.token == heldOutsideStandIn, state.expiresAt, state.reported)
	}
	h.pass(30 * time.Minute)
	if h.cp.requestCount() != 1 {
		t.Fatalf("a check before the hint: %d requests", h.cp.requestCount())
	}
	h.pass(31 * time.Minute)
	if h.cp.requestCount() != 2 || h.cp.requests[1].body["mcpToken"] != heldOutsideStandIn {
		t.Fatalf("the next check: %d requests", h.cp.requestCount())
	}
	if h.host.restartCount() != 0 {
		t.Fatalf("restarts = %d after the second check", h.host.restartCount())
	}
}
