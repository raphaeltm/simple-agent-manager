package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/messagereport"
)

func messageRouteRequest(t *testing.T, s *Server, mux *http.ServeMux, method, path, body, tokenWorkspace string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if tokenWorkspace != "" {
		if s.jwtValidator == nil {
			validator, key := newWorkspaceCreateJWTValidator(t, "node-test")
			s.jwtValidator = validator
			nodeTestKeys[s] = key
		}
		req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, nodeTestKeys[s], "node-test", tokenWorkspace))
		req.Header.Set("X-SAM-Node-Id", "node-test")
		req.Header.Set("X-SAM-Workspace-Id", strings.Split(req.URL.Path, "/")[2])
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func TestMessageSessionRoutesAuthenticateSwitchReplayAndConflict(t *testing.T) {
	t.Setenv("MSG_BATCH_MAX_SIZE", "1")
	s, _ := newServerWithoutReporter(t)
	s.upsertWorkspaceRuntime("ws", "", "", "running", "", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "old"})
	r := s.getOrCreateReporter("ws", "project", "old")
	defer s.shutdownAllReporters()
	for _, id := range []string{"one", "two"} {
		if err := r.Enqueue(messagereport.Message{MessageID: id, Role: "assistant", Content: "original"}); err != nil {
			t.Fatal(err)
		}
	}
	mux := http.NewServeMux()
	s.setupRoutes(mux)
	path := "/workspaces/ws/message-session"
	body := `{"oldSessionId":"old","newSessionId":"new"}`
	for _, scope := range []string{"", "foreign-workspace"} {
		response := messageRouteRequest(t, s, mux, "POST", path, body, scope)
		if response.Code != http.StatusUnauthorized {
			t.Fatalf("unauthorized switch status=%d body=%s", response.Code, response.Body.String())
		}
		if r.CurrentSessionID() != "old" {
			t.Fatal("unauthorized switch changed reporter")
		}
	}
	malformed := messageRouteRequest(t, s, mux, "POST", path, `{"oldSessionId":"old"}`, "ws")
	if malformed.Code != http.StatusBadRequest {
		t.Fatalf("missing identity accepted: %d", malformed.Code)
	}
	for attempt := 0; attempt < 2; attempt++ {
		response := messageRouteRequest(t, s, mux, "POST", path, body, "ws")
		if response.Code != http.StatusOK {
			t.Fatalf("switch/replay %d: %d %s", attempt, response.Code, response.Body.String())
		}
	}
	conflict := messageRouteRequest(t, s, mux, "POST", path, `{"oldSessionId":"old","newSessionId":"third"}`, "ws")
	if conflict.Code != http.StatusConflict || r.CurrentSessionID() != "new" {
		t.Fatalf("stale handoff accepted: %d", conflict.Code)
	}
	for _, scope := range []string{"", "foreign-workspace"} {
		response := messageRouteRequest(t, s, mux, "GET", "/workspaces/ws/message-quarantine?after=0", "", scope)
		if response.Code != http.StatusUnauthorized {
			t.Fatalf("unauthorized export: %d", response.Code)
		}
	}
	var page messagereport.QuarantinePage
	response := messageRouteRequest(t, s, mux, "GET", "/workspaces/ws/message-quarantine?after=0", "", "ws")
	if response.Code != 200 {
		t.Fatalf("export failed: %d %s", response.Code, response.Body.String())
	}
	if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Messages) != 1 || !page.HasMore || page.Messages[0].SessionID != "old" || page.NextAfter != 1 {
		t.Fatalf("wrong original export page: %+v", page)
	}
	next := messageRouteRequest(t, s, mux, "GET", "/workspaces/ws/message-quarantine?after=1", "", "ws")
	if err := json.Unmarshal(next.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if next.Code != 200 || len(page.Messages) != 1 || page.HasMore || page.Messages[0].MessageID != "two" {
		t.Fatalf("cursor lost original: %d %+v", next.Code, page)
	}
	invalid := messageRouteRequest(t, s, mux, "GET", "/workspaces/ws/message-quarantine?after=-1", "", "ws")
	if invalid.Code != 400 {
		t.Fatalf("invalid cursor accepted: %d", invalid.Code)
	}
}

func TestMessageExportRouteReadsDiskWhenStartupPreservationRefuses(t *testing.T) {
	t.Setenv("MSG_QUARANTINE_MAX_SIZE", "1")
	s, _ := newServerWithoutReporter(t)
	s.upsertWorkspaceRuntime("ws", "", "", "running", "", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "old"})
	r := s.getOrCreateReporter("ws", "project", "old")
	if err := r.Enqueue(messagereport.Message{MessageID: "old-original", Role: "assistant", Content: "first"}); err != nil {
		t.Fatal(err)
	}
	if err := r.SetSessionID("new"); err != nil {
		t.Fatal(err)
	}
	if err := r.Enqueue(messagereport.Message{MessageID: "pending-original", Role: "tool", Content: "second"}); err != nil {
		t.Fatal(err)
	}
	s.shutdownAllReporters()
	if reporter := s.getOrCreateReporter("ws", "project", "third"); reporter != nil {
		s.shutdownAllReporters()
		t.Fatal("over-capacity startup should refuse")
	}
	mux := http.NewServeMux()
	s.setupRoutes(mux)
	switchResponse := messageRouteRequest(t, s, mux, "POST", "/workspaces/ws/message-session", `{"oldSessionId":"old","newSessionId":"third"}`, "ws")
	if switchResponse.Code != 503 {
		t.Fatalf("unavailable reporter must refuse handoff: %d", switchResponse.Code)
	}
	response := messageRouteRequest(t, s, mux, "GET", "/workspaces/ws/message-quarantine", "", "ws")
	var page messagereport.QuarantinePage
	if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if response.Code != 200 || len(page.Messages) != 2 || page.Messages[1].MessageID != "pending-original" || page.Messages[1].Reason != "preservation_pending" {
		t.Fatalf("disk-only recovery lost originals: status=%d page=%+v", response.Code, page)
	}
	create := postAgentSessionCreate(t, s, "ws", "new-agent", "third", "project")
	if create.Code != 503 {
		t.Fatalf("refused reporter startup bypassed preservation: %d", create.Code)
	}
	if _, ok := s.agentSessions.Get("ws", "new-agent"); ok {
		t.Fatal("startup refusal published new producer")
	}
}
