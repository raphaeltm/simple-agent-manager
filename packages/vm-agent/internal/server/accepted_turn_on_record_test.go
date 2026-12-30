package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/persistence"
)

// SAM counts an accepted prompt as delivered and never sends it again. These tests take a copy of the
// VM's disk at the instant the agent answers, as if the agent died right then, and start the next
// agent from that copy: the turn SAM was told about must come back as cut off, not as an idle chat.

// answerSnapshot is a response writer that copies the VM's disk when a positive answer is written.
type answerSnapshot struct {
	*httptest.ResponseRecorder
	t    *testing.T
	s    *Server
	once sync.Once
	dir  string
	// lockRecords copies the chat records under their writer's lock, so a write racing the answer
	// lands wholly before or after the copy. Not for a test that itself holds that lock.
	lockRecords bool
}

func (a *answerSnapshot) WriteHeader(code int) {
	if code < http.StatusMultipleChoices {
		a.once.Do(func() { a.dir = copyVMDisk(a.t, a.s, a.lockRecords) })
	}
	a.ResponseRecorder.WriteHeader(code)
}

// copyVMDisk copies the state store and the chat records, what a new agent starts from.
func copyVMDisk(t *testing.T, s *Server, lockRecords bool) string {
	t.Helper()
	dir := t.TempDir()
	// The chat records first: they are what a write racing the answer would change.
	if lockRecords {
		s.rememberedSessionsMu.Lock()
	}
	err := os.CopyFS(filepath.Join(dir, "sessions"), os.DirFS(s.rememberedSessionsDir()))
	if lockRecords {
		s.rememberedSessionsMu.Unlock()
	}
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", s.config.PersistenceDBPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if _, err := db.ExecContext(context.Background(), "VACUUM INTO ?", filepath.Join(dir, "state.db")); err != nil {
		t.Fatal(err)
	}
	return dir
}

// postWithSnapshot sends a node-management request and copies the disk as it is answered.
func postWithSnapshot(t *testing.T, s *Server, handler http.HandlerFunc, session string, body map[string]any, lockRecords ...bool) *answerSnapshot {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(string(raw)))
	r.SetPathValue("workspaceId", "ws")
	r.SetPathValue("sessionId", session)
	r.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, nodeTestKeys[s], "node-test", "ws"))
	r.Header.Set("X-SAM-Node-Id", "node-test")
	r.Header.Set("X-SAM-Workspace-Id", "ws")
	w := &answerSnapshot{ResponseRecorder: httptest.NewRecorder(), t: t, s: s, lockRecords: len(lockRecords) > 0 && lockRecords[0]}
	handler(w, r)
	return w
}

func followUp(delivery string, housekeeping bool) map[string]any {
	return map[string]any{"prompt": "go on", "messageId": "message-" + delivery, "deliveryId": delivery,
		"protocolVersion": vmExecutionProtocolVersion, "housekeeping": housekeeping}
}

// readyChat starts a chat and waits until its first turn has finished.
func readyChat(t *testing.T, vm *rentedVM, s *Server) {
	t.Helper()
	vm.startChat(s, "session")
	waitUntil(t, func() bool {
		return vm.listed(s, "session") == "ready" && vm.record(s, "session").Conversation != "" && vm.record(s, "session").TurnStartedAt == 0
	}, "the finished first turn")
}

// restartFrom starts the next agent on a copy of the disk and returns the turn it reported cut off.
func restartFrom(t *testing.T, vm *rentedVM, dir string) int64 {
	t.Helper()
	vm.mu.Lock()
	vm.settled = nil
	vm.mu.Unlock()
	next := &rentedVM{t: t, dir: dir, control: vm.control}
	after := next.startAgent("success")
	after.ResumeRememberedSessions()
	waitForResumes(t, after)
	var report agentRestartReport
	waitUntil(t, func() bool {
		vm.mu.Lock()
		defer vm.mu.Unlock()
		if len(vm.settled) == 0 {
			return false
		}
		report = vm.settled[0]
		return true
	}, "the restart report")
	if !report.Restored {
		t.Fatalf("the chat did not come back: %+v", report)
	}
	return report.CutOffTurn
}

// The agent answers "accepted" only once the turn is on disk. The record's writer is held while the
// prompt arrives, so an answer given before the turn is saved is caught on the copied disk.
func TestAnAcceptedPromptIsOnRecordWhenSAMHearsSo(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("oncethenhang") // the follow-up's turn stays open, as when the agent dies in it
	readyChat(t, vm, s)

	s.rememberedSessionsMu.Lock()
	answered := make(chan *answerSnapshot, 1)
	go func() { answered <- postWithSnapshot(t, s, s.handleSendPrompt, "session", followUp("next", false)) }()
	time.Sleep(200 * time.Millisecond) // long enough for an early answer to be written
	s.rememberedSessionsMu.Unlock()
	w := <-answered
	if w.Code != http.StatusAccepted || w.dir == "" {
		t.Fatalf("follow-up: %d %s", w.Code, w.Body)
	}
	if turn := restartFrom(t, vm, w.dir); turn == 0 {
		t.Fatal("SAM was told the prompt was accepted, and the restart brought the chat back idle: the message is lost")
	}
}

// A first message is the same: SAM takes the start's 202 as the message delivered.
func TestAStartedChatIsOnRecordWhenSAMHearsSo(t *testing.T) {
	for name, delivery := range map[string]map[string]any{
		"unversioned start": {},
		"versioned start":   {"deliveryId": "first", "messageId": "message-first", "protocolVersion": vmExecutionProtocolVersion},
	} {
		t.Run(name, func(t *testing.T) {
			vm := newRentedVM(t)
			s := vm.startAgent("success")
			s.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
			if _, _, err := s.agentSessions.CreateRouted("ws", "session", "", "", "project", "chat"); err != nil {
				t.Fatal(err)
			}
			if err := s.store.InsertTab(persistence.Tab{ID: "session", WorkspaceID: "ws", Type: "chat"}); err != nil {
				t.Fatal(err)
			}
			body := map[string]any{"agentType": "claude-code", "initialPrompt": "begin"}
			for key, value := range delivery {
				body[key] = value
			}
			w := postWithSnapshot(t, s, s.handleStartAgentSession, "session", body, true)
			if w.Code != http.StatusAccepted || w.dir == "" {
				t.Fatalf("start: %d %s", w.Code, w.Body)
			}
			var saved rememberedSession
			raw, err := os.ReadFile(filepath.Join(w.dir, "sessions", rememberedSessionName("session")))
			if err == nil {
				err = json.Unmarshal(raw, &saved)
			}
			if err != nil || saved.TurnStartedAt == 0 {
				t.Fatalf("SAM was told the chat started, and the disk then held no turn (%v)", err)
			}
			// The next agent, started from that disk, brings the first turn back as cut off.
			if turn := restartFrom(t, vm, w.dir); turn == 0 {
				t.Fatal("SAM was told the chat started, and the restart brought it back idle: the first message is lost")
			}
		})
	}
}

// A start whose first turn cannot be saved is refused, before anything runs, and SAM's next try of the
// same start is taken. The chat's own record is not saved either (a full disk when the chat begins), so
// the refusal must come from the failed save, not from finding no record and taking the chat for one
// that is not kept.
func TestAStartWhoseTurnCannotBeSavedIsRefusedAndTakenLater(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("a read-only folder does not stop root")
	}
	for name, delivery := range map[string]map[string]any{
		"unversioned start": {},
		"versioned start":   {"deliveryId": "first", "messageId": "message-first", "protocolVersion": vmExecutionProtocolVersion},
	} {
		t.Run(name, func(t *testing.T) {
			vm := newRentedVM(t)
			s := vm.startAgent("success")
			s.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
			if _, _, err := s.agentSessions.CreateRouted("ws", "session", "", "", "project", "chat"); err != nil {
				t.Fatal(err)
			}
			if err := s.store.InsertTab(persistence.Tab{ID: "session", WorkspaceID: "ws", Type: "chat"}); err != nil {
				t.Fatal(err)
			}
			folder := s.rememberedSessionsDir()
			if err := os.MkdirAll(folder, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(folder, 0o500); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(folder, 0o700) })
			body := map[string]any{"agentType": "claude-code", "initialPrompt": "begin"}
			for key, value := range delivery {
				body[key] = value
			}

			refused := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", "session", "/", body)
			if refused.Code < http.StatusBadRequest {
				t.Fatalf("a start whose turn was not saved was answered %d %s", refused.Code, refused.Body)
			}
			if _, versioned := delivery["deliveryId"]; versioned {
				var answer versionedPromptResponse
				if err := json.Unmarshal(refused.Body.Bytes(), &answer); err != nil {
					t.Fatal(err)
				}
				if refused.Code != http.StatusConflict || answer.Status != "not_ready" || answer.Reason != turnNotSavedReason ||
					answer.Receipt.State != persistence.PromptReceiptAccepted || answer.Receipt.CompletedAt != nil {
					t.Fatalf("refusal = %d %+v", refused.Code, answer)
				}
			}
			if got := vm.listed(s, "session"); got == "prompting" || got == "ready" {
				t.Fatalf("the refused start ran the agent: %s", got)
			}

			if err := os.Chmod(folder, 0o700); err != nil {
				t.Fatal(err)
			}
			if taken := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", "session", "/", body); taken.Code != http.StatusAccepted {
				t.Fatalf("SAM's next try: %d %s", taken.Code, taken.Body)
			}
			if saved, err := s.readRememberedSession(rememberedSessionName("session")); err != nil || saved.TurnStartedAt == 0 {
				t.Fatalf("the taken start left no turn on record: %+v %v", saved, err)
			}
		})
	}
}

// A turn that cannot be saved is refused, and SAM's next try of the same delivery is taken.
func TestAPromptWhoseTurnCannotBeSavedIsRefusedAndTakenLater(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("a read-only folder does not stop root")
	}
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	readyChat(t, vm, s)
	folder := s.rememberedSessionsDir()
	if err := os.Chmod(folder, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(folder, 0o700) })

	refused := nodeManagementPOST(t, s, s.handleSendPrompt, "ws", "session", "/", map[string]any{
		"prompt": "go on", "messageId": "message-next", "deliveryId": "next", "protocolVersion": vmExecutionProtocolVersion})
	if refused.Code != http.StatusConflict {
		t.Fatalf("a turn that was not saved was answered %d", refused.Code)
	}
	// SAM reads this body (tests/fixtures/durable-execution-protocol-v1.json, notSavedPrompt): the
	// reason tells it no turn is running, so it neither stops one nor reads the open receipt as taken.
	var body versionedPromptResponse
	if err := json.Unmarshal(refused.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Status != "not_ready" || body.Reason != turnNotSavedReason || body.SessionID != "session" ||
		body.Receipt.DeliveryID != "next" || body.Receipt.RuntimeIdentity != s.executionRuntimeID ||
		body.Receipt.State != persistence.PromptReceiptAccepted || body.Receipt.CompletedAt != nil {
		t.Fatalf("refusal body = %+v", body)
	}
	receipt, err := s.store.GetPromptDelivery("ws", "session", "next", s.executionRuntimeID)
	if err != nil || receipt.State != persistence.PromptReceiptAccepted {
		t.Fatalf("the refused delivery must stay open for SAM's next try: %+v %v", receipt, err)
	}
	if got := vm.listed(s, "session"); got != "ready" {
		t.Fatalf("the refused prompt kept the agent: %s", got)
	}

	if err := os.Chmod(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	if code := vm.prompt(s, "session", "next"); code != http.StatusAccepted {
		t.Fatalf("SAM's next try: %d", code)
	}
	waitUntil(t, vm.answered(s, "session", "next"), "the answer")
	// Taken once: a later repeat of the answered delivery is a duplicate, not a second turn.
	if code := vm.prompt(s, "session", "next"); code != http.StatusOK {
		t.Fatalf("a repeat of the answered delivery: %d", code)
	}
}

// Two tries of one delivery while its turn cannot be saved yet: neither is answered as taken until
// the turn is on disk, then one is taken and the other refused, and a later repeat reads "duplicate".
func TestARepeatedDeliveryIsNotTakenBeforeItsTurnIsSaved(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	readyChat(t, vm, s)

	s.rememberedSessionsMu.Lock()
	var unlock sync.Once
	release := func() { unlock.Do(s.rememberedSessionsMu.Unlock) }
	t.Cleanup(release)
	answers := make(chan int, 2)
	for range 2 {
		go func() { answers <- vm.prompt(s, "session", "next") }()
	}
	early := []int{}
	deadline := time.After(300 * time.Millisecond)
	for waiting := true; waiting; {
		select {
		case code := <-answers:
			early = append(early, code)
		case <-deadline:
			waiting = false
		}
	}
	release()
	for _, code := range early {
		if code == http.StatusOK || code == http.StatusAccepted {
			t.Fatalf("a try was answered %d before its turn was saved", code)
		}
	}
	codes := map[int]int{}
	for _, code := range early {
		codes[code]++
	}
	for range 2 - len(early) {
		codes[<-answers]++
	}
	if codes[http.StatusAccepted] != 1 || codes[http.StatusConflict] != 1 {
		t.Fatalf("the two tries were answered %v, want one 202 and one 409", codes)
	}
	if code := vm.prompt(s, "session", "next"); code != http.StatusOK {
		t.Fatalf("a repeat after the turn was saved: %d", code)
	}
	waitUntil(t, vm.answered(s, "session", "next"), "the answer")
}

// SAM's own housekeeping question is not user work: it does not wait for the record and is not
// continued after a restart.
func TestAHousekeepingPromptIsNotPutOnRecord(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	readyChat(t, vm, s)

	s.rememberedSessionsMu.Lock()
	w := postWithSnapshot(t, s, s.handleSendPrompt, "session", followUp("tidy", true))
	s.rememberedSessionsMu.Unlock()
	if w.Code != http.StatusAccepted {
		t.Fatalf("housekeeping: %d %s", w.Code, w.Body)
	}
	if turn := restartFrom(t, vm, w.dir); turn != 0 {
		t.Fatalf("a housekeeping question became a turn to continue: %d", turn)
	}
}

// On someone's own machine no turn is continued after a restart, so nothing is written or waited for.
func TestAnOwnMachineAcceptsWithoutPuttingATurnOnRecord(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	s.config.ResumeSessionsOnStart = true
	readyChat(t, vm, s)

	s.rememberedSessionsMu.Lock()
	code := vm.prompt(s, "session", "next")
	s.rememberedSessionsMu.Unlock()
	if code != http.StatusAccepted {
		t.Fatalf("own machine follow-up: %d", code)
	}
	waitUntil(t, vm.answered(s, "session", "next"), "the answer")
}

// A caller without a delivery id (a subtask message, an attention answer) also takes the 202 as
// delivered, so it too is answered only once the turn is on disk.
func TestAnUnversionedPromptIsOnRecordWhenSAMHearsSo(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("oncethenhang")
	readyChat(t, vm, s)

	s.rememberedSessionsMu.Lock()
	answered := make(chan *answerSnapshot, 1)
	go func() {
		answered <- postWithSnapshot(t, s, s.handleSendPrompt, "session",
			map[string]any{"prompt": "go on", "messageId": "message-unversioned"})
	}()
	time.Sleep(200 * time.Millisecond) // long enough for an early answer to be written
	s.rememberedSessionsMu.Unlock()
	w := <-answered
	if w.Code != http.StatusAccepted || w.dir == "" {
		t.Fatalf("follow-up: %d %s", w.Code, w.Body)
	}
	if turn := restartFrom(t, vm, w.dir); turn == 0 {
		t.Fatal("the caller was told the prompt was taken, and the restart brought the chat back idle")
	}
}

func TestAnUnversionedPromptWhoseTurnCannotBeSavedIsRefused(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("a read-only folder does not stop root")
	}
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	readyChat(t, vm, s)
	folder := s.rememberedSessionsDir()
	if err := os.Chmod(folder, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(folder, 0o700) })
	unversioned := map[string]any{"prompt": "go on", "messageId": "message-unversioned"}

	refused := nodeManagementPOST(t, s, s.handleSendPrompt, "ws", "session", "/", unversioned)
	var body struct{ Status, Reason string }
	if err := json.Unmarshal(refused.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if refused.Code != http.StatusConflict || body.Status != "not_ready" || body.Reason != turnNotSavedReason {
		t.Fatalf("a turn that was not saved was answered %d %+v", refused.Code, body)
	}
	if got := vm.listed(s, "session"); got != "ready" {
		t.Fatalf("the refused prompt kept the agent: %s", got)
	}

	if err := os.Chmod(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	if taken := nodeManagementPOST(t, s, s.handleSendPrompt, "ws", "session", "/", unversioned); taken.Code != http.StatusAccepted {
		t.Fatalf("the next try: %d %s", taken.Code, taken.Body)
	}
}
