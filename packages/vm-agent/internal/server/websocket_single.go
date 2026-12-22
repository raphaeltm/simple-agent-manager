package server

import (
	"encoding/json"
	"github.com/gorilla/websocket"
	"log/slog"
	"net/http"
	"sync"
	"time"
)

func (s *Server) handleTerminalWS(w http.ResponseWriter, r *http.Request) {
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

	rows := 24
	cols := 80
	if r.URL.Query().Get("rows") != "" {
		if err := json.Unmarshal([]byte(r.URL.Query().Get("rows")), &rows); err != nil {
			rows = 24
		}
	}
	if r.URL.Query().Get("cols") != "" {
		if err := json.Unmarshal([]byte(r.URL.Query().Get("cols")), &cols); err != nil {
			cols = 80
		}
	}
	rows = clampTerminalDimension(rows, 24)
	cols = clampTerminalDimension(cols, 80)

	ptySession, err := runtime.PTY.CreateSession(userID, rows, cols)
	if err != nil && isContainerUnavailableError(err) {
		slog.Warn("Terminal session create failed due to unavailable container, attempting recovery", "workspace", workspaceID, "error", err)
		if recoverErr := s.recoverWorkspaceRuntime(r.Context(), runtime); recoverErr != nil {
			slog.Error("Terminal recovery failed", "workspace", workspaceID, "error", recoverErr)
		} else {
			ptySession, err = runtime.PTY.CreateSession(userID, rows, cols)
		}
	}
	if err != nil {
		_ = conn.WriteJSON(wsMessage{Type: "error", Data: json.RawMessage(`"Failed to create terminal session"`)})
		return
	}
	var closeSessionOnce sync.Once
	closeSession := func() {
		closeSessionOnce.Do(func() {
			if err := runtime.PTY.CloseSession(ptySession.ID); err != nil {
				slog.Warn("Failed to close single-terminal PTY session", "sessionID", ptySession.ID, "error", err)
			}
		})
	}
	defer closeSession()

	s.appendNodeEvent(workspaceID, "info", "terminal.session_open", "Terminal session opened", map[string]interface{}{"sessionId": ptySession.ID})

	sessionData, err := json.Marshal(map[string]string{"sessionId": ptySession.ID})
	if err != nil {
		slog.Error("Failed to marshal session data", "error", err)
		return
	}
	_ = conn.WriteJSON(wsMessage{Type: "session", Data: sessionData})

	var writeMu sync.Mutex
	stopHeartbeat := s.configureTerminalWebSocket(conn, &writeMu)
	defer stopHeartbeat()
	limiter := newTerminalWSLimiter(s.config.TerminalWSMessageRate, s.config.TerminalWSMessageBurst)
	done := make(chan struct{})
	go func() {
		defer close(done)
		buf := make([]byte, 4096)
		for {
			n, readErr := ptySession.Read(buf)
			if readErr != nil {
				return
			}
			if n > 0 {
				outputData, marshalErr := json.Marshal(map[string]string{"data": string(buf[:n])})
				if marshalErr != nil {
					slog.Error("Failed to marshal terminal output", "error", marshalErr)
					return
				}
				writeMu.Lock()
				writeErr := conn.WriteJSON(wsMessage{Type: "output", Data: outputData})
				writeMu.Unlock()
				if writeErr != nil {
					return
				}
			}
		}
	}()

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
		case "input":
			var input wsInputData
			if err := json.Unmarshal(msg.Data, &input); err != nil {
				continue
			}
			_, _ = ptySession.Write([]byte(input.Data))
		case "resize":
			var resize wsResizeData
			if err := json.Unmarshal(msg.Data, &resize); err != nil {
				continue
			}
			resize.Rows = clampTerminalDimension(resize.Rows, 24)
			resize.Cols = clampTerminalDimension(resize.Cols, 80)
			_ = ptySession.Resize(resize.Rows, resize.Cols)
		case "ping":
			writeMu.Lock()
			_ = conn.WriteJSON(wsMessage{Type: "pong"})
			writeMu.Unlock()
		}
	}

	closeSession()
	<-done
}
