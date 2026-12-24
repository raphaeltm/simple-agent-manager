package server

import (
	"github.com/gorilla/websocket"
	"log/slog"
	"net/http"
	"strings"
)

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
