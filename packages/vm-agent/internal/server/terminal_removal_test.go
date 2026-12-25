package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/agentsessions"
)

// Exercise the shipped router, including the per-workspace URL form older
// browser bookmarks used. A missing terminal must never upgrade or fall into
// another authenticated handler.
func TestRemovedTerminalEndpointsReturnNotFound(t *testing.T) {
	s := newContractTestServer()
	mux := http.NewServeMux()
	s.setupRoutes(mux)
	for _, prefix := range []string{"", "/workspaces/ws-existing"} {
		for _, endpoint := range []struct{ method, path string }{
			{http.MethodGet, "/terminal/ws"},
			{http.MethodGet, "/terminal/ws/multi"},
			{http.MethodPost, "/terminal/resize"},
		} {
			t.Run(prefix+endpoint.path, func(t *testing.T) {
				request := httptest.NewRequest(endpoint.method, prefix+endpoint.path, nil)
				request.Header.Set("Connection", "Upgrade")
				request.Header.Set("Upgrade", "websocket")
				response := httptest.NewRecorder()
				mux.ServeHTTP(response, request)
				if response.Code != http.StatusNotFound {
					t.Fatalf("removed route returned %d, want 404", response.Code)
				}
			})
		}
	}
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/health", nil))
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), "healthy") {
		t.Fatalf("live health control = %d %s", response.Code, response.Body.String())
	}
}

// The old `sessions` value counted human PTYs. Preserve workspace listing
// without silently reusing that field for all agent-session records.
func TestWorkspaceListingOmitsRemovedTerminalSessionCount(t *testing.T) {
	s, key := mcpBuildTestServer(t)
	s.workspaces["ws-listed"] = &WorkspaceRuntime{ID: "ws-listed", Repository: "owner/repo", Status: "running"}
	s.agentSessions = agentsessions.NewManager()
	if _, _, err := s.agentSessions.Create("ws-listed", "chat-1", "Chat", ""); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	s.setupRoutes(mux)
	request := httptest.NewRequest(http.MethodGet, "/workspaces", nil)
	request.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, key, s.config.NodeID, ""))
	request.Header.Set("X-SAM-Node-Id", s.config.NodeID)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("workspace list = %d %s", response.Code, response.Body.String())
	}
	var payload struct {
		Workspaces []map[string]any `json:"workspaces"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Workspaces) != 1 || payload.Workspaces[0]["id"] != "ws-listed" || payload.Workspaces[0]["status"] != "running" {
		t.Fatalf("workspace list lost the active workspace: %#v", payload.Workspaces)
	}
	if _, exists := payload.Workspaces[0]["sessions"]; exists {
		t.Fatal("workspace list retained the removed terminal session count")
	}
}
