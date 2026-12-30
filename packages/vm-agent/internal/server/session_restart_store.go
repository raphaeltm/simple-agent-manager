package server

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/url"
	"os"

	"github.com/workspace/vm-agent/internal/agentsessions"
)

// The chat records of the restart memory (session_restart_memory.go) on disk.

func rememberedSessionName(sessionID string) string { return sessionID + ".json" }

// urlCarriesCredential is true for an address with a user name, password or query, where keys are
// often put; an address that cannot be read counts as one too.
func urlCarriesCredential(address string) bool {
	if address == "" {
		return false
	}
	parsed, err := url.Parse(address)
	return err != nil || parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery
}

// readRememberedSession and saveRememberedSession go through os.Root: a session id reaches them from
// a request, and a name that points outside the directory is refused.
func (s *Server) readRememberedSession(name string) (rememberedSession, error) {
	var remembered rememberedSession
	dir, err := os.OpenRoot(s.rememberedSessionsDir())
	if err != nil {
		return remembered, err
	}
	defer dir.Close()
	body, err := dir.ReadFile(name)
	if err == nil {
		err = json.Unmarshal(body, &remembered)
	}
	return remembered, err
}

// The caller holds rememberedSessionsMu. A chat that is gone is not saved again, and on a rented VM
// neither is one that was stopped: it ended there, while an own machine keeps it to be resumed.
func (s *Server) saveRememberedSession(remembered rememberedSession) {
	if _, ok := s.agentSessions.Get(remembered.WorkspaceID, remembered.SessionID); !ok {
		return
	}
	if remembered.Status == agentsessions.StatusStopped && !s.config.ResumeSessionsOnStart {
		delete(s.unsavedSessions, remembered.SessionID)
		s.removeRememberedSession(rememberedSessionName(remembered.SessionID))
		return
	}
	if urlCarriesCredential(remembered.Profile.OpencodeBaseURL) {
		// The record holds no credential, so this chat cannot be kept. It ends with the agent, as
		// every chat did before chats were kept.
		delete(s.unsavedSessions, remembered.SessionID)
		s.removeRememberedSession(rememberedSessionName(remembered.SessionID))
		slog.Warn("Chat will not come back after a restart: its model endpoint address carries a credential", "sessionId", remembered.SessionID)
		return
	}
	if err := s.writeRememberedSession(remembered); err != nil {
		slog.Warn("Chat will not come back after a restart: its settings were not saved", "sessionId", remembered.SessionID, "error", err)
		// Kept so a prompt's turn is not taken for that of a chat that is not kept (recordAcceptedTurn).
		if s.unsavedSessions == nil {
			s.unsavedSessions = map[string]rememberedSession{}
		}
		s.unsavedSessions[remembered.SessionID] = remembered
		return
	}
	delete(s.unsavedSessions, remembered.SessionID)
}

func (s *Server) writeRememberedSession(remembered rememberedSession) error {
	body, err := json.Marshal(remembered)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(s.rememberedSessionsDir(), 0o700); err != nil {
		return err
	}
	dir, err := os.OpenRoot(s.rememberedSessionsDir())
	if err != nil {
		return err
	}
	defer dir.Close()
	name := rememberedSessionName(remembered.SessionID)
	if err := dir.WriteFile(name+".tmp", body, 0o600); err != nil {
		return err
	}
	return dir.Rename(name+".tmp", name)
}

// removeRememberedSession removes a record and an unfinished write of it, which a crash between
// writing and renaming leaves behind.
func (s *Server) removeRememberedSession(name string) {
	dir, err := os.OpenRoot(s.rememberedSessionsDir())
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			slog.Error("Chat settings not removed", "file", name, "error", err)
		}
		return
	}
	defer func() { _ = dir.Close() }()
	for _, file := range []string{name, name + ".tmp"} {
		if err := dir.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
			slog.Error("Chat settings not removed", "file", file, "error", err)
		}
	}
}
