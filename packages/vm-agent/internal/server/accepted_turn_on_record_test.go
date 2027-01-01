package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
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

// readyChat starts a chat and waits until its first turn has finished. An empty turn on record is
// not enough: an own machine never puts a turn on record, so the turn's end is read from what SAM
// was told and from the host itself.
func readyChat(t *testing.T, vm *rentedVM, s *Server) {
	t.Helper()
	vm.startChat(s, "session")
	waitUntil(t, func() bool {
		return vm.listed(s, "session") == "ready" && vm.record(s, "session").Conversation != "" &&
			vm.record(s, "session").TurnStartedAt == 0 && vm.toldTurnEnded() && !hostPrompting(s, "session")
	}, "the finished first turn")
}

// toldTurnEnded reports whether SAM has been told a turn started and then ended, without
// consuming what it was told.
func (vm *rentedVM) toldTurnEnded() bool {
	vm.mu.Lock()
	defer vm.mu.Unlock()
	prompting := false
	for _, activity := range vm.activities {
		if activity == "prompting" {
			prompting = true
		} else if prompting && activity == "idle" {
			return true
		}
	}
	return false
}

func hostPrompting(s *Server, id string) bool {
	s.sessionHostMu.Lock()
	host := s.sessionHosts["ws:"+id]
	s.sessionHostMu.Unlock()
	return host == nil || host.IsPrompting()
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

// recordingCheckpoint holds the chat records' writer lock until a prompt reaches the step that puts
// its turn on record, so an answer given before the turn is saved is caught on the copied disk.
type recordingCheckpoint struct {
	reached chan struct{}
	// inHandling is whether that step ran inside the prompt's own handling. A turn saved apart from
	// it is not waited for, and its save could race the answer.
	inHandling atomic.Bool
}

// holdRecordsUntilRecording takes the writer lock. Call it before the prompt is sent.
func holdRecordsUntilRecording(s *Server) *recordingCheckpoint {
	c := &recordingCheckpoint{reached: make(chan struct{})}
	var once sync.Once
	s.turnRecordingHook = func() {
		once.Do(func() {
			c.inHandling.Store(calledFrom(postWithSnapshot))
			close(c.reached)
		})
	}
	s.rememberedSessionsMu.Lock()
	return c
}

// calledFrom reports whether fn is on the calling goroutine's stack.
func calledFrom(fn any) bool {
	name := runtime.FuncForPC(reflect.ValueOf(fn).Pointer()).Name()
	pcs := make([]uintptr, 256)
	frames := runtime.CallersFrames(pcs[:runtime.Callers(2, pcs)])
	for {
		frame, more := frames.Next()
		if frame.Function == name {
			return true
		}
		if !more {
			return false
		}
	}
}

// releaseRecordsAtRecording releases the writer lock once the prompt waits on it, or once the
// prompt is answered without reaching it, and returns the answer.
func releaseRecordsAtRecording(t *testing.T, s *Server, c *recordingCheckpoint, answered <-chan *answerSnapshot) *answerSnapshot {
	t.Helper()
	select {
	case <-c.reached:
		s.rememberedSessionsMu.Unlock()
		if !c.inHandling.Load() {
			t.Fatal("the turn was put on record apart from the prompt's handling, so the answer did not wait for it")
		}
		return <-answered
	case w := <-answered:
		s.rememberedSessionsMu.Unlock()
		return w
	case <-time.After(10 * time.Second):
		s.rememberedSessionsMu.Unlock()
		t.Fatal("the prompt neither reached its turn's recording nor was answered")
		return nil
	}
}

// The agent answers "accepted" only once the turn is on disk. The record's writer is held until the
// prompt waits on it, so an answer given before the turn is saved is caught on the copied disk.
func TestAnAcceptedPromptIsOnRecordWhenSAMHearsSo(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("oncethenhang") // the follow-up's turn stays open, as when the agent dies in it
	readyChat(t, vm, s)

	reached := holdRecordsUntilRecording(s)
	answered := make(chan *answerSnapshot, 1)
	go func() { answered <- postWithSnapshot(t, s, s.handleSendPrompt, "session", followUp("next", false)) }()
	w := releaseRecordsAtRecording(t, s, reached, answered)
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
	release := sync.OnceFunc(s.rememberedSessionsMu.Unlock)
	defer release() // also when the request fails the test: the agent's cleanup takes this lock
	w := postWithSnapshot(t, s, s.handleSendPrompt, "session", followUp("tidy", true))
	release()
	if w.Code != http.StatusAccepted {
		t.Fatalf("housekeeping: %d %s", w.Code, w.Body)
	}
	if turn := restartFrom(t, vm, w.dir); turn != 0 {
		t.Fatalf("a housekeeping question became a turn to continue: %d", turn)
	}
}

// A turn that was written but cannot be read back is refused, and taken off the record again: nothing
// would end it, and the next agent would report the refused prompt as cut-off work. The write lands
// on a leftover file only its owner may write, so the record it becomes cannot be read.
func TestATurnThatCannotBeReadBackIsTakenOffTheRecord(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("an unreadable file does not stop root")
	}
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	readyChat(t, vm, s)
	record := filepath.Join(s.rememberedSessionsDir(), rememberedSessionName("session"))
	if err := os.WriteFile(record+".tmp", nil, 0o200); err != nil {
		t.Fatal(err)
	}

	if code := vm.prompt(s, "session", "next"); code != http.StatusConflict {
		t.Fatalf("a turn that could not be read back was answered %d", code)
	}
	if err := os.Chmod(record, 0o600); err != nil {
		t.Fatal(err)
	}
	remembered, err := s.readRememberedSession(rememberedSessionName("session"))
	if err != nil || remembered.Conversation == "" {
		t.Fatalf("the chat's record: %+v %v", remembered, err)
	}
	if remembered.TurnStartedAt != 0 {
		t.Fatal("the refused prompt's turn stayed on record")
	}
	if code := vm.prompt(s, "session", "next"); code != http.StatusAccepted {
		t.Fatalf("SAM's next try: %d", code)
	}
	waitUntil(t, vm.answered(s, "session", "next"), "the answer")
}

// On someone's own machine no turn is continued after a restart, so nothing is written or waited for.
func TestAnOwnMachineAcceptsWithoutPuttingATurnOnRecord(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	s.config.ResumeSessionsOnStart = true
	readyChat(t, vm, s)

	s.rememberedSessionsMu.Lock()
	release := sync.OnceFunc(s.rememberedSessionsMu.Unlock)
	defer release() // also when the request fails the test: the agent's cleanup takes this lock
	code := vm.prompt(s, "session", "next")
	release()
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

	reached := holdRecordsUntilRecording(s)
	answered := make(chan *answerSnapshot, 1)
	go func() {
		answered <- postWithSnapshot(t, s, s.handleSendPrompt, "session",
			map[string]any{"prompt": "go on", "messageId": "message-unversioned"})
	}()
	w := releaseRecordsAtRecording(t, s, reached, answered)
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

// A chat whose record could not be written keeps that record in memory (recordAcceptedTurn). When
// the chat is suspended meanwhile, the kept record says so too: a later write of it must never
// bring the chat back as running.
func TestAnUnsavedChatRecordFollowsItsStatus(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("a read-only folder does not stop root")
	}
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	s.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
	if _, _, err := s.agentSessions.CreateRouted("ws", "session", "", "", "project", "chat"); err != nil {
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
	s.rememberSession("ws", "session", "claude-code", acp.AcpInteractionRuntimeConfig{})
	s.rememberedSessionsMu.Lock()
	_, kept := s.unsavedSessions["session"]
	s.rememberedSessionsMu.Unlock()
	if !kept {
		t.Fatal("the chat whose record could not be written was not kept")
	}

	if _, err := s.agentSessions.Suspend("ws", "session"); err != nil {
		t.Fatal(err)
	}
	s.rememberSessionStatus("ws", "session")
	s.rememberedSessionsMu.Lock()
	unsaved := s.unsavedSessions["session"]
	s.rememberedSessionsMu.Unlock()
	if unsaved.Status != agentsessions.StatusSuspended {
		t.Fatalf("the kept record of a suspended chat says %q", unsaved.Status)
	}
}

// A start that finds the agent held by a prompt admitted but not yet running (the host still reads
// ready) leaves the chat's turn on record: that prompt's own turn end clears it, not the start.
func TestAStartThatLosesTheAgentLeavesAnAdmittedPromptsTurn(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	readyChat(t, vm, s)
	s.sessionHostMu.Lock()
	host := s.sessionHosts["ws:session"]
	s.sessionHostMu.Unlock()
	// Admitted as handleVersionedPromptDelivery admits a prompt, its turn saved by the server's own
	// step, and held before it runs.
	params, err := buildInitialPromptParamsWithMessageID("go on", "", "message-held")
	if err != nil {
		t.Fatal(err)
	}
	reqID, _ := json.Marshal("held")
	held, ok, err := host.AcceptPromptRecorded(t.Context(), reqID, params, "control-plane", false, "held", nil,
		func() error { return s.recordAcceptedTurn("session") })
	if err != nil || !ok {
		t.Fatalf("the prompt was not admitted: %v %v", ok, err)
	}
	t.Cleanup(func() { held.Abort(errors.New("the test is over")) })
	if vm.record(s, "session").TurnStartedAt == 0 || host.Status() != acp.HostReady {
		t.Fatalf("the admitted prompt: turn %d, host %s", vm.record(s, "session").TurnStartedAt, host.Status())
	}

	start := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", "session", "/", map[string]any{
		"agentType": "claude-code", "initialPrompt": "begin again", "deliveryId": "second-start",
		"messageId": "message-second-start", "protocolVersion": vmExecutionProtocolVersion,
	})
	if start.Code != http.StatusAccepted {
		t.Fatalf("start: %d %s", start.Code, start.Body)
	}
	waitUntil(t, func() bool {
		receipt, err := s.store.GetPromptDelivery("ws", "session", "second-start", s.executionRuntimeID)
		return err == nil && receipt.CompletedAt != nil
	}, "the start to give up its prompt")
	if turn := vm.record(s, "session").TurnStartedAt; turn == 0 {
		t.Fatal("the start that lost the agent ended the admitted prompt's turn on record")
	}
}

// queuedStartChat registers a chat on a rented VM the way SAM does before a wake's fresh start.
func queuedStartChat(t *testing.T, s *Server) {
	t.Helper()
	s.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
	if _, _, err := s.agentSessions.CreateRouted("ws", "session", "", "", "project", "chat"); err != nil {
		t.Fatal(err)
	}
	if err := s.store.InsertTab(persistence.Tab{ID: "session", WorkspaceID: "ws", Type: "chat"}); err != nil {
		t.Fatal(err)
	}
}

// A wake's fresh start that carries the queued message (followUp("queued")'s text and identity).
func queuedStart() map[string]any {
	return map[string]any{"agentType": "claude-code", "initialPrompt": "go on", "messageId": "message-queued",
		"deliveryId": "queued", "protocolVersion": vmExecutionProtocolVersion, "queuedPrompt": true}
}

// SAM hears that a wake's fresh agent took the queued message only as the "duplicate" answer to its
// own delivery, once the message is admitted. By then its turn is on disk: a restart from the disk
// as it was at that answer brings the chat back with the turn cut off, not idle. (That the turn is
// saved before the message is taken is TestAQueuedStartWhoseTurnCannotBeSavedLeavesTheMessageOpen:
// agent selection writes the chat's record too, so its writer cannot be held here to order it.)
func TestAQueuedStartsMessageIsOnRecordWhenSAMHearsItWasTaken(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("hang")
	queuedStartChat(t, s)
	if started := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", "session", "/", queuedStart()); started.Code != http.StatusAccepted {
		t.Fatalf("start: %d %s", started.Code, started.Body)
	}
	waitUntil(t, func() bool {
		receipt, err := s.store.GetPromptDelivery("ws", "session", "queued", s.executionRuntimeID)
		return err == nil && receipt.State == persistence.PromptReceiptInFlight
	}, "the fresh agent to take the queued message")

	w := postWithSnapshot(t, s, s.handleSendPrompt, "session", followUp("queued", false), true)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"duplicate"`) || w.dir == "" {
		t.Fatalf("SAM's delivery of the queued message: %d %s", w.Code, w.Body)
	}
	if turn := restartFrom(t, vm, w.dir); turn == 0 {
		t.Fatal("SAM heard the queued message was taken, and a restart brought the chat back idle")
	}
}

// A wake's fresh agent whose turn cannot be saved does not take the queued message: the receipt stays
// open, no turn runs, SAM's delivery is refused as not ready, and once the record can be written the
// delivery is taken and runs.
func TestAQueuedStartWhoseTurnCannotBeSavedLeavesTheMessageOpen(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("a read-only folder does not stop root")
	}
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	queuedStartChat(t, s)
	folder := s.rememberedSessionsDir()
	if err := os.MkdirAll(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(folder, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(folder, 0o700) })

	if started := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", "session", "/", queuedStart()); started.Code != http.StatusAccepted {
		t.Fatalf("start: %d %s", started.Code, started.Body)
	}
	waitUntil(t, func() bool { return vm.listed(s, "session") == "ready" }, "the fresh agent")
	// Liveness: the start ran to its end (its admission refused the message) before the check.
	waitUntil(t, func() bool {
		s.queuedStartsMu.Lock()
		defer s.queuedStartsMu.Unlock()
		return len(s.queuedStarts) == 0
	}, "the start to finish")
	receipt, err := s.store.GetPromptDelivery("ws", "session", "queued", s.executionRuntimeID)
	if err != nil || receipt.State != persistence.PromptReceiptAccepted || receipt.CompletedAt != nil {
		t.Fatalf("a message whose turn was not saved must stay open: %+v %v", receipt, err)
	}
	if vm.listed(s, "session") != "ready" {
		t.Fatal("the message whose turn was not saved ran")
	}

	refused := nodeManagementPOST(t, s, s.handleSendPrompt, "ws", "session", "/", followUp("queued", false))
	var answer versionedPromptResponse
	if err := json.Unmarshal(refused.Body.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}
	if refused.Code != http.StatusConflict || answer.Status != "not_ready" || answer.Reason != turnNotSavedReason {
		t.Fatalf("SAM's delivery while the turn cannot be saved = %d %+v", refused.Code, answer)
	}

	if err := os.Chmod(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	if taken := nodeManagementPOST(t, s, s.handleSendPrompt, "ws", "session", "/", followUp("queued", false)); taken.Code != http.StatusAccepted {
		t.Fatalf("SAM's next try: %d %s", taken.Code, taken.Body)
	}
	waitUntil(t, vm.answered(s, "session", "queued"), "the answer")
}

// A wake's fresh start that carries the queued message puts no turn on record while its agent starts:
// the message's admission does. A restart meanwhile brings the chat back idle and SAM's delivery of
// the still-open message runs it; a turn on record would be continued as well, answering it twice.
// A plain start (control) is on record from its 202.
func TestAQueuedStartPutsNoTurnOnRecordWhileItsAgentStarts(t *testing.T) {
	plain := map[string]any{"agentType": "claude-code", "initialPrompt": "begin"}
	for name, tc := range map[string]struct {
		body     map[string]any
		recorded bool
	}{
		"queued start":          {queuedStart(), false},
		"plain start (control)": {plain, true},
	} {
		t.Run(name, func(t *testing.T) {
			vm := newRentedVM(t)
			s := vm.startAgent("hangnew") // its conversation never opens: the start stays under way
			queuedStartChat(t, s)
			if started := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", "session", "/", tc.body); started.Code != http.StatusAccepted {
				t.Fatalf("start: %d %s", started.Code, started.Body)
			}
			waitUntil(t, func() bool { return vm.listed(s, "session") == "starting" }, "the agent to be starting")
			if recorded := vm.record(s, "session").TurnStartedAt != 0; recorded != tc.recorded {
				t.Fatalf("turn on record while the agent starts = %v, want %v", recorded, tc.recorded)
			}
		})
	}
}

// A start whose agent fails ends the first turn it put on record: nothing runs it, and a restart must
// not continue it.
func TestAStartWhoseAgentFailsLeavesNoTurnOnRecord(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	s.acpConfig.ProcessLauncher = failingStartLauncher{}
	queuedStartChat(t, s)
	if started := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", "session", "/",
		map[string]any{"agentType": "claude-code", "initialPrompt": "begin"}); started.Code != http.StatusAccepted {
		t.Fatalf("start: %d %s", started.Code, started.Body)
	}
	waitUntil(t, func() bool { return vm.listed(s, "session") == "error" }, "the failed start")
	waitUntil(t, func() bool { return vm.record(s, "session").TurnStartedAt == 0 }, "the first turn to end on record")
}

// The queued start's delivery is claimed and finished elsewhere while the start selects its agent
// (a submit of the same message won). The start's own claim then finds nothing to claim: the turn
// was that submit's and has ended, so the start leaves no turn on record for a restart to continue.
func TestAQueuedStartWhoseMessageWasTakenElsewhereLeavesNoTurnOnRecord(t *testing.T) {
	vm := newRentedVM(t)
	inner := vm.control.Config.Handler
	entered, gate := make(chan struct{}, 8), make(chan struct{})
	open := sync.OnceFunc(func() { close(gate) })
	wrapped := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/agent-key") {
			entered <- struct{}{}
			<-gate
		}
		inner.ServeHTTP(w, r)
	}))
	t.Cleanup(wrapped.Close)
	t.Cleanup(open)
	vm.control = wrapped
	s := vm.startAgent("success")
	queuedStartChat(t, s)
	if started := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", "session", "/", queuedStart()); started.Code != http.StatusAccepted {
		t.Fatalf("start: %d %s", started.Code, started.Body)
	}
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("no selection")
	}
	if _, claimed, err := s.store.ClaimPromptDelivery("ws", "session", "queued", s.executionRuntimeID); err != nil || !claimed {
		t.Fatalf("claim: %v %v", claimed, err)
	}
	if err := s.store.CompletePromptDelivery("ws", "session", "queued", s.executionRuntimeID, "end_turn", ""); err != nil {
		t.Fatal(err)
	}
	open()
	waitUntil(t, func() bool {
		s.queuedStartsMu.Lock()
		defer s.queuedStartsMu.Unlock()
		return len(s.queuedStarts) == 0
	}, "start to finish")
	receipt, err := s.store.GetPromptDelivery("ws", "session", "queued", s.executionRuntimeID)
	if err != nil || receipt.State != persistence.PromptReceiptCompleted {
		t.Fatalf("receipt %+v %v", receipt, err)
	}
	if turn := vm.record(s, "session").TurnStartedAt; turn != 0 {
		t.Fatalf("turn left on record: %d (status %s)", turn, vm.listed(s, "session"))
	}
	if got := vm.listed(s, "session"); got != "ready" {
		t.Fatalf("status %s", got)
	}
}

// A plain start that leaves the chat to a queued start under way does not run the turn it put on
// record, so it ends that turn: otherwise a restart before the queued start admits its message would
// continue a turn that nothing ran. The queued start is registered directly, so the plain start always
// finds it under way.
func TestAPlainStartThatLeavesTheChatToAQueuedStartEndsItsTurnOnRecord(t *testing.T) {
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	queuedStartChat(t, s)
	logs := captureLog(t)
	if !s.beginQueuedStart("ws", "session", "queued") {
		t.Fatal("the queued start was not registered")
	}
	t.Cleanup(func() { s.endQueuedStart("ws", "session", "queued") })
	if started := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", "session", "/",
		map[string]any{"agentType": "claude-code", "initialPrompt": "begin"}); started.Code != http.StatusAccepted {
		t.Fatalf("start: %d %s", started.Code, started.Body)
	}
	waitUntil(t, func() bool {
		return len(logs.lines("Agent start left to the queued start of this chat")) > 0
	}, "the plain start to leave the chat to the queued start")
	if vm.record(s, "session").Conversation == "" {
		t.Fatal("the chat has no record, so its turn could not be checked")
	}
	waitUntil(t, func() bool { return vm.record(s, "session").TurnStartedAt == 0 }, "the plain start's turn to end on record")
}
