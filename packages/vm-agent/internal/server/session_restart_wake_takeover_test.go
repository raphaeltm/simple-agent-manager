package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/persistence"
)

// A wake message that arrives while a chat's first start is still selecting its agent takes the agent
// over (#3374), and the start then sends nothing. On a rented VM the start has already put its first
// turn on record, so a restart in that window continues the first message. The restore note SAM sends
// with the start of a chat whose save could not be restored reaches the wake message, and the turn is
// put on record once and closed once: it stays on record while the message runs, the start is not
// taken for a failure, the message is answered once, and nothing is left for a later restart.
func TestAFailedRestoreNoteReachesTheWakeMessageThatTakesOverTheFirstStart(t *testing.T) {
	prompts := make(chan json.RawMessage, 4)
	answer := make(chan struct{})
	var answerOnce sync.Once
	release := func() { answerOnce.Do(func() { close(answer) }) }
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		prompts <- raw
		<-answer
		_, _ = io.WriteString(w, `{}`)
	}))
	t.Cleanup(model.Close)
	t.Cleanup(release) // runs before the server closes
	vm := newRentedVM(t)
	s := vm.startAgent("success")
	s.acpConfig.ProcessLauncher = wakePromptLauncher{model.URL}
	barrier := &wakeReadyBarrier{ready: make(chan struct{}), release: make(chan struct{})}
	s.acpConfig.ErrorReporter = barrier
	unblock := func() {
		select {
		case <-barrier.release:
		default:
			close(barrier.release)
		}
	}
	t.Cleanup(unblock)

	s.upsertWorkspaceRuntime("ws", "owner/repo", "main", "running", "token", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "chat"})
	if _, _, err := s.agentSessions.CreateRouted("ws", "session", "", "", "project", "chat"); err != nil {
		t.Fatal(err)
	}
	if err := s.store.InsertTab(persistence.Tab{ID: "session", WorkspaceID: "ws", Type: "chat"}); err != nil {
		t.Fatal(err)
	}
	note := "Files from this chat's last sleep are missing. Call recover_saved_files before continuing work that depended on them."
	w := nodeManagementPOST(t, s, s.handleStartAgentSession, "ws", "session", "/", map[string]any{"agentType": "claude-code", "initialPrompt": "begin", "injectedInstructions": note})
	if w.Code != http.StatusAccepted {
		t.Fatalf("start: %d %s", w.Code, w.Body)
	}
	select {
	case <-barrier.ready:
	case <-time.After(10 * time.Second):
		t.Fatal("the first start never made its agent ready")
	}
	if vm.record(s, "session").TurnStartedAt == 0 {
		t.Fatal("the first start did not put its turn on record before selecting the agent")
	}
	if code := vm.prompt(s, "session", "wake"); code != http.StatusAccepted {
		t.Fatalf("the wake message was answered %d", code)
	}
	// The wake message reaches the agent while the start is still held, so the start finds the agent
	// busy with it when it goes on.
	select {
	case raw := <-prompts:
		if !strings.Contains(string(raw), "go on") || !strings.Contains(string(raw), "recover_saved_files") {
			t.Fatalf("the wake message reached the agent without the restore note: %s", raw)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the wake message never reached the agent while the start was held")
	}
	unblock()
	// The model holds its answer, so the start finds the agent busy with the wake message. Give the
	// start time to finish: it must take the busy agent for a takeover, not for a failed start.
	time.Sleep(300 * time.Millisecond)
	if status := vm.listed(s, "session"); status != "prompting" {
		t.Fatalf("the wake message's turn is not running while its answer is held: %q", status)
	}
	if vm.record(s, "session").TurnStartedAt == 0 {
		t.Fatal("the start ended the wake message's turn on record while it was still running")
	}
	assertNoStartFailure(t, s)
	release()

	waitUntil(t, vm.answered(s, "session", "wake"), "the wake message's answer")
	waitUntil(t, func() bool { return vm.record(s, "session").TurnStartedAt == 0 }, "the turn to end on record")
	// The start sent nothing of its own: no second prompt, and so no second turn.
	select {
	case raw := <-prompts:
		t.Fatalf("a second prompt reached the agent: %s", raw)
	case <-time.After(300 * time.Millisecond):
	}
	if told := vm.told(); slices.Contains(strings.Fields(told), "error") {
		t.Fatalf("the taken-over start was reported as a failure: SAM was told %q", told)
	}
	assertNoStartFailure(t, s)
}

func assertNoStartFailure(t *testing.T, s *Server) {
	t.Helper()
	s.eventMu.Lock()
	defer s.eventMu.Unlock()
	for _, event := range s.nodeEvents {
		if event.Type == "agent_session.start_failed" {
			t.Fatalf("the taken-over start was recorded as failed: %+v", event)
		}
	}
}
