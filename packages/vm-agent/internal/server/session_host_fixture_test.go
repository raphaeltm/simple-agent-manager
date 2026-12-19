package server

import "testing"

// A factory consumes an admitted manager row, as the real create/start/viewer
// routes do. Older direct-factory fixtures supplied only a detached copy.
func registerHostSessionFixture(t *testing.T, s *Server, workspaceID, sessionID string) {
	t.Helper()
	if s.agentSessions == nil {
		return
	}
	if _, exists := s.agentSessions.Get(workspaceID, sessionID); exists {
		return
	}
	if _, _, err := s.agentSessions.Create(workspaceID, sessionID, "Fixture", ""); err != nil {
		t.Fatal(err)
	}
}
