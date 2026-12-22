package server

import (
	"encoding/json"
	"github.com/gorilla/websocket"
	"github.com/workspace/vm-agent/internal/persistence"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
)

func (s *Server) handleMultiTerminalWS(w http.ResponseWriter, r *http.Request) {
	workspaceID := s.resolveWorkspaceIDForWebsocket(r)
	if workspaceID == "" {
		http.Error(w, "Missing workspace route", http.StatusBadRequest)
		return
	}

	userID, ok := s.authenticateWorkspaceWebsocket(w, r, workspaceID)
	if !ok {
		return
	}

	runtime := s.upsertWorkspaceRuntimeForAttach(workspaceID)
	if !s.requireWorkspaceReconnectState(w, r, runtime) {
		return
	}

	upgrader := s.createUpgrader()
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		slog.Error("WebSocket upgrade failed", "error", err)
		return
	}
	defer conn.Close()

	attachedSessions := make(map[string]struct{})
	var asMu sync.Mutex
	var writeMu sync.Mutex
	stopHeartbeat := s.configureTerminalWebSocket(conn, &writeMu)
	defer stopHeartbeat()
	limiter := newTerminalWSLimiter(s.config.TerminalWSMessageRate, s.config.TerminalWSMessageBurst)

	defer func() {
		asMu.Lock()
		ids := make([]string, 0, len(attachedSessions))
		for id := range attachedSessions {
			ids = append(ids, id)
		}
		asMu.Unlock()

		if len(ids) > 0 {
			for _, id := range ids {
				if sess := runtime.PTY.GetSession(id); sess != nil {
					sess.SetAttachedWriter(nil)
				}
			}
			runtime.PTY.OrphanSessions(ids)
		}
	}()

	attachWriter := func(sessionID string) {
		sess := runtime.PTY.GetSession(sessionID)
		if sess == nil {
			return
		}
		sess.SetAttachedWriter(&wsWriter{conn: conn, writeMu: &writeMu, sessionID: sessionID})
	}

	sendSessionError := func(sessionID, errMsg string) {
		errorData, marshalErr := json.Marshal(map[string]string{"error": errMsg})
		if marshalErr != nil {
			slog.Error("Failed to marshal session error", "error", marshalErr)
			return
		}
		writeMu.Lock()
		_ = conn.WriteJSON(wsMessage{Type: "error", SessionID: sessionID, Data: errorData})
		writeMu.Unlock()
	}

	for {
		_, message, err := conn.ReadMessage()
		if err != nil {
			break
		}
		if !limiter.allow(time.Now()) {
			writeMu.Lock()
			_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "rate limit exceeded"))
			writeMu.Unlock()
			break
		}

		var msg wsMessage
		if err := json.Unmarshal(message, &msg); err != nil {
			continue
		}

		switch msg.Type {
		case "list_sessions":
			activeSessions := runtime.PTY.GetActiveSessionsForUser(userID)
			sessionInfos := make([]SessionInfo, len(activeSessions))
			for i, si := range activeSessions {
				sessionInfos[i] = SessionInfo{
					SessionID:        si.ID,
					Name:             si.Name,
					Status:           si.Status,
					WorkingDirectory: si.WorkingDirectory,
					CreatedAt:        si.CreatedAt,
					LastActivityAt:   si.LastActivityAt,
				}
			}
			writeMu.Lock()
			_ = conn.WriteMessage(websocket.TextMessage, NewSessionListMessage(sessionInfos))
			writeMu.Unlock()

		case "reattach_session":
			var data wsReattachSessionData
			if err := json.Unmarshal(msg.Data, &data); err != nil {
				continue
			}
			if err := s.validateTerminalSessionID(data.SessionID); err != nil {
				sendSessionError(data.SessionID, "invalid session ID")
				continue
			}

			existing := runtime.PTY.GetSession(data.SessionID)
			if existing == nil {
				sendSessionError(data.SessionID, "session not found")
				continue
			}
			if existing.UserID != userID {
				sendSessionError(data.SessionID, "not authorized")
				continue
			}

			ptySession, err := runtime.PTY.ReattachSession(data.SessionID)
			if err != nil {
				sendSessionError(data.SessionID, err.Error())
				continue
			}
			if data.Rows > 0 && data.Cols > 0 {
				data.Rows = clampTerminalDimension(data.Rows, 24)
				data.Cols = clampTerminalDimension(data.Cols, 80)
				_ = ptySession.Resize(data.Rows, data.Cols)
			}

			asMu.Lock()
			attachedSessions[data.SessionID] = struct{}{}
			asMu.Unlock()

			dir := ""
			if ptySession.Cmd != nil {
				dir = ptySession.Cmd.Dir
			}
			writeMu.Lock()
			_ = conn.WriteMessage(websocket.TextMessage, NewSessionReattachedMessage(data.SessionID, dir, ""))
			writeMu.Unlock()

			scrollback := ptySession.OutputBuffer.ReadAll()
			if len(scrollback) > 0 {
				writeMu.Lock()
				_ = conn.WriteMessage(websocket.TextMessage, NewScrollbackMessage(data.SessionID, string(scrollback)))
				writeMu.Unlock()
			}
			attachWriter(data.SessionID)

		case "create_session":
			var data wsCreateSessionData
			if err := json.Unmarshal(msg.Data, &data); err != nil {
				continue
			}
			if err := s.validateTerminalSessionID(data.SessionID); err != nil {
				sendSessionError(data.SessionID, "invalid session ID")
				continue
			}
			requestedWorkDir := strings.TrimSpace(data.WorkDir)
			if requestedWorkDir != "" {
				containerID, defaultWorkDir, user, resolveErr := s.resolveContainerForWorkspace(workspaceID)
				if resolveErr != nil {
					sendSessionError(data.SessionID, resolveErr.Error())
					continue
				}
				effectiveWorkDir, resolveErr := s.resolveExplicitWorktreeWorkDir(r.Context(), workspaceID, containerID, user, defaultWorkDir, requestedWorkDir)
				if resolveErr != nil {
					sendSessionError(data.SessionID, resolveErr.Error())
					continue
				}
				requestedWorkDir = effectiveWorkDir
			}

			data.Rows = clampTerminalDimension(data.Rows, 24)
			data.Cols = clampTerminalDimension(data.Cols, 80)
			ptySession, err := runtime.PTY.CreateSessionWithID(data.SessionID, userID, data.Rows, data.Cols, requestedWorkDir)
			if err != nil && isContainerUnavailableError(err) {
				slog.Warn("Multi-terminal session create failed due to unavailable container, attempting recovery", "workspace", workspaceID, "error", err)
				if recoverErr := s.recoverWorkspaceRuntime(r.Context(), runtime); recoverErr != nil {
					slog.Error("Multi-terminal recovery failed", "workspace", workspaceID, "error", recoverErr)
				} else {
					ptySession, err = runtime.PTY.CreateSessionWithID(data.SessionID, userID, data.Rows, data.Cols, requestedWorkDir)
				}
			}
			if err != nil {
				sendSessionError(data.SessionID, err.Error())
				continue
			}
			if data.Name != "" {
				_ = runtime.PTY.SetSessionName(data.SessionID, data.Name)
			}

			// Persist terminal tab for cross-device continuity
			label := data.Name
			if label == "" {
				label = "Terminal"
			}
			if s.store != nil {
				tabCount, _ := s.store.TabCount(workspaceID)
				if err := s.store.InsertTab(persistence.Tab{
					ID:          data.SessionID,
					WorkspaceID: workspaceID,
					Type:        "terminal",
					Label:       label,
					SortOrder:   tabCount,
				}); err != nil {
					slog.Warn("Failed to persist terminal tab", "error", err)
				}
			}

			asMu.Lock()
			attachedSessions[data.SessionID] = struct{}{}
			asMu.Unlock()

			attachWriter(data.SessionID)

			ptySession.StartOutputReader(
				func(sessionID string, payload []byte) {
					sess := runtime.PTY.GetSession(sessionID)
					if sess == nil {
						return
					}
					writer := sess.GetAttachedWriter()
					if writer != nil {
						_, _ = writer.Write(payload)
					}
				},
				func(sessionID string) {},
			)

			createdData, marshalErr := json.Marshal(map[string]interface{}{
				"sessionId":        data.SessionID,
				"workingDirectory": ptySession.Cmd.Dir,
			})
			if marshalErr != nil {
				slog.Error("Failed to marshal session_created data", "error", marshalErr)
				continue
			}
			writeMu.Lock()
			_ = conn.WriteJSON(wsMessage{Type: "session_created", SessionID: data.SessionID, Data: createdData})
			writeMu.Unlock()

		case "close_session":
			var data wsCloseSessionData
			if err := json.Unmarshal(msg.Data, &data); err != nil {
				continue
			}
			if err := s.validateTerminalSessionID(data.SessionID); err != nil {
				sendSessionError(data.SessionID, "invalid session ID")
				continue
			}

			ptySession := runtime.PTY.GetSession(data.SessionID)
			if ptySession == nil {
				sendSessionError(data.SessionID, "session not found")
				continue
			}
			if ptySession.UserID != userID {
				sendSessionError(data.SessionID, "not authorized")
				continue
			}

			asMu.Lock()
			delete(attachedSessions, data.SessionID)
			asMu.Unlock()

			if err := runtime.PTY.CloseSession(data.SessionID); err != nil {
				sendSessionError(data.SessionID, err.Error())
				continue
			}

			// Remove persisted terminal tab
			if s.store != nil {
				if err := s.store.DeleteTab(data.SessionID); err != nil {
					slog.Warn("Failed to delete persisted terminal tab", "error", err)
				}
			}

			closedData, marshalErr := json.Marshal(map[string]interface{}{"sessionId": data.SessionID, "reason": "user_requested"})
			if marshalErr != nil {
				slog.Error("Failed to marshal session_closed data", "error", marshalErr)
				continue
			}
			writeMu.Lock()
			_ = conn.WriteJSON(wsMessage{Type: "session_closed", SessionID: data.SessionID, Data: closedData})
			writeMu.Unlock()

		case "input":
			sessionID := msg.SessionID
			if sessionID == "" {
				asMu.Lock()
				for id := range attachedSessions {
					sessionID = id
					break
				}
				asMu.Unlock()
			}
			if sessionID != "" {
				if err := s.validateTerminalSessionID(sessionID); err != nil {
					sendSessionError(sessionID, "invalid session ID")
					continue
				}
			}

			var input wsInputData
			if err := json.Unmarshal(msg.Data, &input); err != nil {
				continue
			}

			ptySession := runtime.PTY.GetSession(sessionID)
			if ptySession != nil {
				if ptySession.UserID != userID {
					sendSessionError(sessionID, "not authorized")
					continue
				}
				_, _ = ptySession.Write([]byte(input.Data))
			}

		case "resize":
			sessionID := msg.SessionID
			if sessionID == "" {
				asMu.Lock()
				for id := range attachedSessions {
					sessionID = id
					break
				}
				asMu.Unlock()
			}
			if sessionID != "" {
				if err := s.validateTerminalSessionID(sessionID); err != nil {
					sendSessionError(sessionID, "invalid session ID")
					continue
				}
			}

			var resize wsResizeData
			if err := json.Unmarshal(msg.Data, &resize); err != nil {
				continue
			}
			resize.Rows = clampTerminalDimension(resize.Rows, 24)
			resize.Cols = clampTerminalDimension(resize.Cols, 80)

			ptySession := runtime.PTY.GetSession(sessionID)
			if ptySession != nil {
				if ptySession.UserID != userID {
					sendSessionError(sessionID, "not authorized")
					continue
				}
				_ = ptySession.Resize(resize.Rows, resize.Cols)
			}

		case "rename_session":
			var data wsRenameSessionData
			if err := json.Unmarshal(msg.Data, &data); err != nil {
				continue
			}
			if err := s.validateTerminalSessionID(data.SessionID); err != nil {
				sendSessionError(data.SessionID, "invalid session ID")
				continue
			}
			ptySession := runtime.PTY.GetSession(data.SessionID)
			if ptySession == nil {
				sendSessionError(data.SessionID, "session not found")
				continue
			}
			if ptySession.UserID != userID {
				sendSessionError(data.SessionID, "not authorized")
				continue
			}
			if err := runtime.PTY.SetSessionName(data.SessionID, data.Name); err != nil {
				sendSessionError(data.SessionID, err.Error())
				continue
			}

			renamedData, marshalErr := json.Marshal(map[string]interface{}{"sessionId": data.SessionID, "name": data.Name})
			if marshalErr != nil {
				slog.Error("Failed to marshal session_renamed data", "error", marshalErr)
				continue
			}
			writeMu.Lock()
			_ = conn.WriteJSON(wsMessage{Type: "session_renamed", SessionID: data.SessionID, Data: renamedData})
			writeMu.Unlock()

		case "ping":
			writeMu.Lock()
			_ = conn.WriteJSON(wsMessage{Type: "pong", SessionID: msg.SessionID})
			writeMu.Unlock()
		}
	}
}
