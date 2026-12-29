package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
		"http://user@localhost:41234/mcp",
		// The host after the @ is where the call would go.
		"http://localhost:x@evil.example/mcp",
		"http://127.0.0.1:41234@evil.example:80/mcp",
	} {
		if _, err := normalizeMcpServers([]acp.McpServerEntry{{URL: url, Token: "t"}}); err == nil {
			t.Errorf("%q accepted", url)
		}
	}
	// Loopback with a port and https keep working.
	if _, err := normalizeMcpServers([]acp.McpServerEntry{
		{URL: "http://127.0.0.1:41234/mcp"}, {URL: "http://localhost:41234/mcp"}, {URL: "https://api.example.com/mcp"},
	}); err != nil {
		t.Fatalf("existing addresses refused: %v", err)
	}
}

// The Worker's half of this contract is tests/unit/services/sam-tools-internal-address.test.ts.
func TestSamToolsInternalAddressMatchesTheSharedContract(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "tests", "fixtures", "sam-tools-internal-address-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var contract struct{ Host, EntryURL, StandInToken, Capability string }
	if err := json.Unmarshal(raw, &contract); err != nil {
		t.Fatal(err)
	}
	if acp.SamToolsInternalHost != contract.Host {
		t.Errorf("host = %q, want %q", acp.SamToolsInternalHost, contract.Host)
	}
	entry := acp.McpServerEntry{URL: contract.EntryURL, Token: contract.StandInToken, Name: acp.SamMcpServerName}
	if !acp.SamMcpEntryIsInternalHost(entry) {
		t.Error("the entry the Worker delivers is not recognized")
	}
	s, _ := newMcpTestServer(t)
	if s.agentCapabilities()[contract.Capability] != true {
		t.Errorf("capability %q is not advertised", contract.Capability)
	}
}

// The Worker's own entry goes through the real create-session handler: accepted, registered and
// stored exactly as sent. Another plain-http host in the same position is refused, with no session.
func TestCreateAgentSessionTakesTheInternalAddressAndNoOtherPlainHTTPHost(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "tests", "fixtures", "sam-tools-internal-address-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var contract struct{ EntryURL, StandInToken string }
	if err := json.Unmarshal(raw, &contract); err != nil {
		t.Fatal(err)
	}
	s, store := newMcpTestServer(t)
	s.config.PersistenceDBPath = filepath.Join(t.TempDir(), "vm-agent.db")
	s.workspaces["ws"] = &WorkspaceRuntime{ID: "ws", ProjectID: "project", Status: "running", CallbackToken: "cb"}
	validator, key := newWorkspaceCreateJWTValidator(t, "node-test")
	s.jwtValidator = validator
	create := func(sessionID, url string) *httptest.ResponseRecorder {
		t.Helper()
		body, err := json.Marshal(map[string]any{
			"sessionId": sessionID, "label": "Instant", "chatSessionId": "chat-" + sessionID, "projectId": "project",
			"mcpServers": []map[string]string{{"url": url, "token": contract.StandInToken, "name": acp.SamMcpServerName}},
		})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/workspaces/ws/agent-sessions", bytes.NewReader(body))
		req.SetPathValue("workspaceId", "ws")
		req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, key, "node-test", "ws"))
		req.Header.Set("X-SAM-Workspace-Id", "ws")
		rec := httptest.NewRecorder()
		s.handleCreateAgentSession(rec, req)
		return rec
	}

	if rec := create("refused", "http://other.internal/s/refused/mcp"); rec.Code != http.StatusBadRequest {
		t.Fatalf("another plain-http host: status = %d, want 400: %s", rec.Code, rec.Body.String())
	}
	if _, exists := s.agentSessions.Get("ws", "refused"); exists || len(s.sessionMcpServers["ws:refused"]) != 0 {
		t.Fatal("a refused address left a session or its servers behind")
	}

	if rec := create("instant", contract.EntryURL); rec.Code != http.StatusCreated {
		t.Fatalf("the Worker's entry: status = %d, want 201: %s", rec.Code, rec.Body.String())
	}
	stored, err := store.GetSessionMcpServers("ws", "instant")
	if err != nil {
		t.Fatal(err)
	}
	if registered := s.sessionMcpServers["ws:instant"]; len(registered) != 1 || len(stored) != 1 ||
		registered[0].URL != contract.EntryURL || registered[0].Token != contract.StandInToken ||
		stored[0].URL != contract.EntryURL || stored[0].Token != contract.StandInToken {
		t.Fatalf("registered %#v, stored %#v, want the entry as sent", registered, stored)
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
