package messagereport

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// The Worker contract suite consumes exactly what the real SetSessionID emits.
// This fixture can only be produced by the pre-relink drain, not a direct flush.
func TestSessionSwitchWireFixture(t *testing.T) {
	var captured []apiMessage
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/api/workspaces/ws-1/messages" || req.Header.Get("Authorization") != "Bearer test-token" {
			t.Error("invalid callback URL/auth")
		}
		var body struct {
			Messages []apiMessage `json:"messages"`
		}
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		captured = append(captured, body.Messages...)
		writePersistedCount(w, len(body.Messages))
	}))
	defer server.Close()
	_, r := productionShapedReporter(t, server.URL)
	for i, role := range []string{"assistant", "tool", "assistant"} {
		enqueue(t, r, Message{MessageID: []string{"drain-1", "drain-2", "drain-3"}[i], Role: role, Content: "pending " + role, Timestamp: "2026-12-15T00:00:00Z"})
	}
	if err := r.SetSessionID("sess-2"); err != nil {
		t.Fatal(err)
	}
	if len(captured) != 3 {
		t.Fatalf("SetSessionID did not deliver original rows: %d", len(captured))
	}
	data, err := json.MarshalIndent(map[string]any{"messages": captured}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	data = append(data, '\n')
	path := filepath.Join("..", "..", "..", "..", "apps", "api", "tests", "workers", "fixtures", "session-switch-drain.json")
	if os.Getenv("UPDATE_SESSION_SWITCH_FIXTURE") == "1" {
		if err := os.WriteFile(path, data, 0644); err != nil {
			t.Fatal(err)
		}
	}
	expected, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != string(expected) {
		t.Fatal("SetSessionID wire contract changed; regenerate fixture and run Worker contract suite")
	}
}
