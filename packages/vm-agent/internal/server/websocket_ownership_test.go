package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/workspace/vm-agent/internal/pty"
)

func TestTerminalWS_StaleDisconnectPreservesNewAttachment(t *testing.T) {
	for _, single := range []bool{false, true} {
		name := "multi"
		if single {
			name = "single"
		}
		t.Run(name, func(t *testing.T) { testTerminalTakeover(t, single) })
	}
}

func testTerminalTakeover(t *testing.T, single bool) {
	t.Helper()

	const grace = 150 * time.Millisecond
	s, ts, authID := newTestServer(t)
	s.ptyManager = pty.NewManager(pty.ManagerConfig{DefaultShell: "/bin/sh", GracePeriod: grace})
	t.Cleanup(func() { s.ptyManager.CloseAllSessions() })
	finished := make(chan struct{}, 2)
	ts.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() { finished <- struct{}{} }()
		if r.URL.Path == "/single" {
			s.handleTerminalWS(w, r)
		} else {
			s.handleMultiTerminalWS(w, r)
		}
	})
	firstURL := httptest.Server{URL: ts.URL}
	if single {
		firstURL.URL += "/single"
	}
	a := dialWS(t, &firstURL, authID)
	defer a.Close()
	id := createTakeoverTerminal(t, a, single)
	b := dialWS(t, ts, authID)
	defer b.Close()
	sendJSON(t, b, wsMessage{Type: "reattach_session", Data: mustMarshal(wsReattachSessionData{SessionID: id})})
	readMsgOfType(t, b, MessageTypeSessionReattached)
	// A pong is a read-loop barrier: writer installation has finished before A closes.
	sendJSON(t, b, wsMessage{Type: "ping"})
	readMsgOfType(t, b, MessageTypePong)
	a.Close()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("old handler did not finish cleanup")
	}
	if s.ptyManager.GetSession(id) == nil {
		t.Fatal("stale disconnect closed the new owner's PTY")
	}
	if got := s.ptyManager.GetOrphanedSessionCount(); got != 0 {
		t.Fatalf("stale disconnect orphaned the new owner's PTY: %d", got)
	}
	requireTerminalOutput(t, b, id, "before-grace")
	time.Sleep(2 * grace)
	if s.ptyManager.GetSession(id) == nil {
		t.Fatal("new owner's PTY was reaped")
	}
	requireTerminalOutput(t, b, id, "after-grace")
	process := s.ptyManager.GetSession(id).Cmd.Process
	b.Close()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("owner handler did not finish cleanup")
	}
	if got := s.ptyManager.GetOrphanedSessionCount(); got != 1 {
		t.Fatalf("sole owner disconnect must orphan: got %d", got)
	}
	waitUntil(t, func() bool { return s.ptyManager.GetSession(id) == nil }, "sole owner's orphan reaping")
	waitUntil(t, func() bool { return errors.Is(process.Signal(syscall.Signal(0)), os.ErrProcessDone) }, "sole owner shell process reaped")
}

func requireTerminalOutput(t *testing.T, conn *websocket.Conn, id, marker string) {
	t.Helper()
	// Split the marker so terminal input echo cannot satisfy the output assertion.
	sendJSON(t, conn, wsMessage{Type: "input", SessionID: id, Data: mustMarshal(wsInputData{Data: "printf '%s%s\\n' '" + marker + "' '-received'\n"})})
	var output strings.Builder
	for {
		msg := readMsgOfType(t, conn, MessageTypeOutput)
		var data wsInputData
		if err := json.Unmarshal(msg.Data, &data); err != nil {
			t.Fatal(err)
		}
		output.WriteString(data.Data)
		if strings.Contains(output.String(), marker+"-received") {
			return
		}
	}
}

func createTakeoverTerminal(t *testing.T, a *websocket.Conn, single bool) string {
	t.Helper()
	id := "shared-terminal"
	if single {
		msg := readMsgOfType(t, a, MessageTypeSession)
		var data struct {
			SessionID string `json:"sessionId"`
		}
		if err := json.Unmarshal(msg.Data, &data); err != nil {
			t.Fatal(err)
		}
		id = data.SessionID
	} else {
		sendJSON(t, a, wsMessage{Type: "create_session", Data: mustMarshal(wsCreateSessionData{SessionID: id, Rows: 24, Cols: 80})})
		readMsgOfType(t, a, MessageTypeSessionCreated)
	}
	return id
}
