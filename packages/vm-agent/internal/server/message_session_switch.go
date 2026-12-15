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
	lifecycle := s.workspaceLifecycleLock(workspaceID)
	if err := lifecycle.Lock(req.Context()); err != nil {
		writeError(w, http.StatusConflict, "workspace handoff wait canceled")
		return
	}
	defer lifecycle.Unlock()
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
	if reporter == nil {
		writeError(w, http.StatusServiceUnavailable, "message reporter unavailable; handoff refused")
		return
	}
	if err := s.rememberMessageProducers(workspaceID, reporter); err != nil {
		writeError(w, http.StatusConflict, "cannot preserve producer identities")
		return
	}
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
		page, err = messagereport.ExportQuarantineDatabase(db, messagereport.LoadConfigFromEnv(), after, true)
	}
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "message quarantine unavailable")
		return
	}
	writeJSON(w, http.StatusOK, page)
}

// Backfill every old tab before changing the workspace's current identity. This
// covers tabs that have no live host (including persisted tabs after restart).
func (s *Server) rememberMessageProducers(workspaceID string, reporter *messagereport.Reporter) error {
	if reporter == nil {
		return nil
	}
	oldID := reporter.CurrentSessionID()
	for _, session := range s.agentSessions.List(workspaceID) {
		if _, err := reporter.BindProducer(session.ID, oldID); err != nil {
			return err
		}
	}
	if s.store != nil {
		tabs, err := s.store.ListTabs(workspaceID)
		if err != nil {
			return err
		}
		for _, tab := range tabs {
			if tab.Type == "chat" {
				if _, err := reporter.BindProducer(tab.ID, oldID); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func (s *Server) switchMessageReporterSession(workspaceID string, reporter *messagereport.Reporter, newID string) error {
	if err := s.rememberMessageProducers(workspaceID, reporter); err != nil {
		return err
	}
	return reporter.SetSessionID(newID)
}
