package server

import (
	"encoding/json"
	"github.com/workspace/vm-agent/internal/messagereport"
	"net/http"
	"os"
	"strconv"
)

// The control plane invokes this before replacing its callback binding. Node
// management auth is required; a workspace process cannot relink its reporter.
func (s *Server) handleSwitchMessageSession(w http.ResponseWriter, req *http.Request) {
	workspaceID := req.PathValue("workspaceId")
	if !s.requireNodeManagementAuth(w, req, workspaceID) {
		return
	}
	var body struct {
		OldSessionID string `json:"oldSessionId"`
		NewSessionID string `json:"newSessionId"`
	}
	if err := json.NewDecoder(req.Body).Decode(&body); err != nil || body.OldSessionID == "" || body.NewSessionID == "" {
		writeError(w, http.StatusBadRequest, "oldSessionId and newSessionId are required")
		return
	}
	s.workspaceMu.RLock()
	runtime, ok := s.workspaces[workspaceID]
	projectID := ""
	if ok {
		projectID = runtime.ProjectID
	}
	s.workspaceMu.RUnlock()
	if !ok {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}
	reporter := s.getOrCreateReporter(workspaceID, projectID, body.OldSessionID)
	if err := reporter.SwitchSession(body.OldSessionID, body.NewSessionID); err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"sessionId": body.NewSessionID})
}

func (s *Server) handleExportMessageQuarantine(w http.ResponseWriter, req *http.Request) {
	workspaceID := req.PathValue("workspaceId")
	if !s.requireNodeManagementAuth(w, req, workspaceID) {
		return
	}
	after, err := strconv.ParseInt(req.URL.Query().Get("after"), 10, 64)
	if req.URL.Query().Get("after") == "" {
		after, err = 0, nil
	}
	if err != nil || after < 0 {
		writeError(w, http.StatusBadRequest, "invalid after cursor")
		return
	}
	s.messageReportersMu.RLock()
	reporter := s.messageReporters[workspaceID]
	s.messageReportersMu.RUnlock()
	var page messagereport.QuarantinePage
	if reporter != nil {
		page, err = reporter.ExportQuarantine(after)
	} else {
		path := messageReporterDBPath(s.config.PersistenceDBPath, workspaceID)
		if _, statErr := os.Stat(path); statErr != nil {
			writeError(w, http.StatusNotFound, "message quarantine not found")
			return
		}
		db, openErr := openSQLiteDB(path)
		if openErr != nil {
			writeError(w, http.StatusServiceUnavailable, "message quarantine unavailable")
			return
		}
		defer db.Close()
		page, err = messagereport.ExportQuarantineDatabase(db, messagereport.LoadConfigFromEnv(), after)
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "message quarantine unavailable")
		return
	}
	writeJSON(w, http.StatusOK, page)
}
