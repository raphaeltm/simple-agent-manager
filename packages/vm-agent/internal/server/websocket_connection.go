// Package server provides WebSocket terminal handlers.
package server

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"

	"github.com/gorilla/websocket"
)

// terminalConnection is the authenticated workspace context shared by both
// terminal protocols. Keep their routing, reconnect gate and upgrade identical.
type terminalConnection struct {
	conn        *websocket.Conn
	runtime     *WorkspaceRuntime
	workspaceID string
	userID      string
}

func (s *Server) openTerminalConnection(w http.ResponseWriter, r *http.Request) *terminalConnection {
	workspaceID := s.resolveWorkspaceIDForWebsocket(r)
	if workspaceID == "" {
		http.Error(w, "Missing workspace route", http.StatusBadRequest)
		return nil
	}
	userID, ok := s.authenticateWorkspaceWebsocket(w, r, workspaceID)
	if !ok {
		return nil
	}
	runtime := s.upsertWorkspaceRuntimeForAttach(workspaceID)
	if !s.requireWorkspaceReconnectState(w, r, runtime) {
		return nil
	}
	upgrader := s.createUpgrader()
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		slog.Error("WebSocket upgrade failed", "error", err)
		return nil
	}
	return &terminalConnection{conn: conn, runtime: runtime, workspaceID: workspaceID, userID: userID}
}

func (s *Server) createUpgrader() websocket.Upgrader {
	return websocket.Upgrader{
		ReadBufferSize:  s.config.WSReadBufferSize,
		WriteBufferSize: s.config.WSWriteBufferSize,
		CheckOrigin: func(r *http.Request) bool {
			origin := r.Header.Get("Origin")
			if origin == "" {
				return true
			}
			return s.isOriginAllowed(origin)
		},
	}
}

func (s *Server) isOriginAllowed(origin string) bool {
	for _, allowed := range s.config.AllowedOrigins {
		if allowed == "*" || allowed == origin {
			return true
		}
		if strings.Contains(allowed, "*") && matchWildcardOrigin(origin, allowed) {
			return true
		}
	}
	return false
}

func matchWildcardOrigin(origin, pattern string) bool {
	parts := strings.SplitN(pattern, "*", 2)
	if len(parts) != 2 {
		return false
	}
	prefix := parts[0]
	suffix := parts[1]
	if !strings.HasPrefix(origin, prefix) || !strings.HasSuffix(origin, suffix) {
		return false
	}
	middle := origin[len(prefix) : len(origin)-len(suffix)]
	return !strings.Contains(middle, "/")
}

type wsMessage struct {
	Type      string          `json:"type"`
	SessionID string          `json:"sessionId,omitempty"`
	Data      json.RawMessage `json:"data,omitempty"`
}

type wsInputData struct {
	Data string `json:"data"`
}

type wsResizeData struct {
	Rows int `json:"rows"`
	Cols int `json:"cols"`
}

type wsCreateSessionData struct {
	SessionID string `json:"sessionId"`
	Rows      int    `json:"rows"`
	Cols      int    `json:"cols"`
	Name      string `json:"name,omitempty"`
	WorkDir   string `json:"workDir,omitempty"`
}

type wsCloseSessionData struct {
	SessionID string `json:"sessionId"`
}

type wsRenameSessionData struct {
	SessionID string `json:"sessionId"`
	Name      string `json:"name"`
}

type wsReattachSessionData struct {
	SessionID string `json:"sessionId"`
	Rows      int    `json:"rows"`
	Cols      int    `json:"cols"`
}

type wsWriter struct {
	conn      *websocket.Conn
	writeMu   *sync.Mutex
	sessionID string
}

func (w *wsWriter) Write(p []byte) (int, error) {
	outputData, err := json.Marshal(map[string]string{"data": string(p)})
	if err != nil {
		return 0, fmt.Errorf("marshal terminal output: %w", err)
	}
	w.writeMu.Lock()
	err = w.conn.WriteJSON(wsMessage{
		Type:      "output",
		SessionID: w.sessionID,
		Data:      outputData,
	})
	w.writeMu.Unlock()
	if err != nil {
		return 0, err
	}
	return len(p), nil
}

func (s *Server) authenticateWorkspaceWebsocket(w http.ResponseWriter, r *http.Request, workspaceID string) (string, bool) {
	// Try workspace-scoped cookie first, then legacy cookie.
	session := s.sessionManager.GetSessionForWorkspace(r, workspaceID)
	if session != nil {
		if session.Claims == nil {
			// Invalid session — fall through to token auth.
			slog.Warn("websocket session has nil claims, falling through to token auth",
				"workspaceID", workspaceID)
		} else if session.Claims.Workspace != "" && session.Claims.Workspace != workspaceID {
			// Cookie belongs to a different workspace — skip it and try token auth.
			slog.Debug("websocket session cookie workspace mismatch, falling through to token auth",
				"workspaceID", workspaceID,
				"cookieWorkspace", session.Claims.Workspace)
		} else {
			if session.Claims.Workspace == "" {
				session.Claims.Workspace = workspaceID
			}
			return session.UserID, true
		}
	}

	token := strings.TrimSpace(r.URL.Query().Get("token"))
	if token == "" {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return "", false
	}

	claims, err := s.jwtValidator.ValidateWorkspaceToken(token, workspaceID)
	if err != nil {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return "", false
	}

	createdSession, err := s.sessionManager.CreateSession(claims)
	if err != nil {
		http.Error(w, "Internal Server Error", http.StatusInternalServerError)
		return "", false
	}
	s.sessionManager.SetCookieForWorkspace(w, createdSession, workspaceID)
	return createdSession.UserID, true
}

func (s *Server) resolveWorkspaceIDForWebsocket(r *http.Request) string {
	workspaceID := strings.TrimSpace(s.routedWorkspaceID(r))
	if workspaceID == "" {
		if session := s.sessionManager.GetSessionFromRequest(r); session != nil && session.Claims != nil {
			workspaceID = strings.TrimSpace(session.Claims.Workspace)
		}
	}
	if workspaceID == "" {
		if token := strings.TrimSpace(r.URL.Query().Get("token")); token != "" {
			if claims, err := s.jwtValidator.Validate(token); err == nil {
				workspaceID = strings.TrimSpace(claims.Workspace)
			}
		}
	}
	if workspaceID == "" {
		workspaceID = strings.TrimSpace(s.config.WorkspaceID)
	}
	if workspaceID == "" {
		workspaceID = "default"
	}
	return workspaceID
}

// clampTerminalDimension constrains a terminal dimension (rows or cols)
// to a reasonable range [1, 500]. Out-of-range values return the fallback.
func clampTerminalDimension(value, fallback int) int {
	if value < 1 || value > 500 {
		return fallback
	}
	return value
}
