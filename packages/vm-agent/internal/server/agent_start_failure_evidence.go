package server

import (
	"encoding/json"
	"log/slog"
)

// priorPromptEvidence is the priorPromptAccepted field of an agent_start_failed callback. It is read
// each time the callback is encoded, so a repeated delivery says what is true when it is sent.
type priorPromptEvidence func() bool

func (evidence priorPromptEvidence) MarshalJSON() ([]byte, error) {
	return json.Marshal(evidence())
}

// priorPromptAccepted says whether an agent in this workspace ever accepted a prompt. SAM can repeat a
// start whose answer it did not get, so a failed start is not proof that no agent worked here.
//
// Accepting a prompt records its text, never empty, on the session and on its tab (persistLastPrompt).
// The sessions answer for this run of the VM agent, and the tabs also for earlier runs.
// SAM ends a workspace only on an explicit false, so anything that cannot be read counts as accepted.
func (s *Server) priorPromptAccepted(workspaceID, sessionID string) bool {
	for _, session := range s.agentSessions.List(workspaceID) {
		if session.LastPrompt != "" {
			return true
		}
	}
	if s.store == nil {
		return true
	}
	tabs, err := s.store.ListTabs(workspaceID)
	if err != nil {
		slog.Warn("Start failure: earlier prompts unreadable, reported as accepted",
			"workspace", workspaceID, "session", sessionID, "error", err)
		return true
	}
	known := false
	for _, tab := range tabs {
		if tab.LastPrompt != "" {
			return true
		}
		known = known || tab.ID == sessionID
	}
	// Without this session's own tab, an earlier run of the VM agent cannot be ruled out.
	return !known
}
