package server

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/persistence"
)

// Idea 01MB1T41694KACJRHEJ6ZA4E5B: a wake that cannot resume the saved agent starts a fresh one,
// and hands it the queued message as its first prompt. The control plane still delivers that
// message afterwards, so the start's receipt must make that delivery a duplicate. Without it the
// delivery is refused as a conflict (or, with a delivery the agent does not know, run twice).
func TestQueuedPromptStartMakesTheLaterDeliveryADuplicate(t *testing.T) {
	for _, tc := range []struct {
		name       string
		queued     bool
		wantCode   int
		wantStatus string
		padded     bool
	}{
		{"start carries the queued message", true, http.StatusOK, "duplicate", false},
		// SAM sends the message as stored; the prompt path trims it before fingerprinting, so the
		// start must too, or a message ending in a newline is refused as a conflict.
		{"queued message with surrounding whitespace", true, http.StatusOK, "duplicate", true},
		{"plain versioned start (control)", false, http.StatusConflict, "conflict", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			modelPrompts := make(chan json.RawMessage, 4)
			releaseModel := make(chan struct{})
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(releaseModel) }) }
			t.Cleanup(release)
			f := newWakePromptFixture(t, false, modelPrompts, releaseModel)
			s := f.server
			// A failed restore: the wake starts a fresh agent.
			restoreWakePromptFixture(t, s, false)

			message := "Did CI pass? Fix it if not."
			if tc.padded {
				message = "  " + message + "\n"
			}
			start := map[string]any{
				"protocolVersion": 1, "deliveryId": "follow-up", "messageId": "message-1",
				"agentType": "openai-codex", "initialPrompt": message, "settingsResolved": true,
				"injectedInstructions": "Resume this conversation from the persisted transcript.",
			}
			if tc.queued {
				start["queuedPrompt"] = true
			}
			response := nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1",
				"/workspaces/workspace-1/agent-sessions/agent-1/start", start)
			if response.Code != http.StatusAccepted {
				t.Fatalf("start=%d %s", response.Code, response.Body)
			}
			// Liveness: the fresh agent's first turn is the queued message, with the recovery text.
			select {
			case raw := <-modelPrompts:
				if !strings.Contains(string(raw), strings.TrimSpace(message)) || !strings.Contains(string(raw), "persisted transcript") {
					t.Fatalf("first turn lost the message or the recovery text: %s", raw)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("the start's prompt never reached the harness")
			}
			release()
			s.sessionHostMu.Lock()
			host := s.sessionHosts["workspace-1:agent-1"]
			s.sessionHostMu.Unlock()
			waitUntil(t, func() bool { return host.Status() == acp.HostReady }, "first turn completion")

			// The control plane's own delivery of the same queued message, as it sends it.
			response = nodeManagementPOST(t, s, s.handleSendPrompt, "workspace-1", "agent-1",
				"/workspaces/workspace-1/agent-sessions/agent-1/prompt",
				map[string]any{"protocolVersion": 1, "deliveryId": "follow-up", "messageId": "message-1", "prompt": message})
			var reply versionedPromptResponse
			if err := json.Unmarshal(response.Body.Bytes(), &reply); err != nil {
				t.Fatalf("delivery reply %d %s: %v", response.Code, response.Body, err)
			}
			if response.Code != tc.wantCode || reply.Status != tc.wantStatus {
				t.Fatalf("delivery=%d %s, want %d %s", response.Code, response.Body, tc.wantCode, tc.wantStatus)
			}
			select {
			case raw := <-modelPrompts:
				t.Fatalf("the queued message ran a second turn: %s", raw)
			case <-time.After(300 * time.Millisecond):
			}
		})
	}
}

func TestQueuedPromptStartRequiresADeliveryID(t *testing.T) {
	s, _ := newRestoreRetryTestServer(t)
	validator, privateKey := newWorkspaceCreateJWTValidator(t, "node-test")
	s.jwtValidator = validator
	body := `{"agentType":"claude-code","initialPrompt":"hello","queuedPrompt":true}`
	req := httptest.NewRequest(http.MethodPost, "/workspaces/ws/agent-sessions/session/start", strings.NewReader(body))
	req.SetPathValue("workspaceId", "ws")
	req.SetPathValue("sessionId", "session")
	req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, privateKey, "node-test", "ws"))
	req.Header.Set("X-SAM-Node-Id", "node-test")
	req.Header.Set("X-SAM-Workspace-Id", "ws")
	rec := httptest.NewRecorder()
	s.handleStartAgentSession(rec, req)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "queuedPrompt requires deliveryId") {
		t.Fatalf("response = %d %s", rec.Code, rec.Body.String())
	}
}

// failingStartLauncher stands for an agent that cannot start (a bad credential, a broken install).
type failingStartLauncher struct{}

func (failingStartLauncher) Start(acp.ProcessConfig) (*acp.AgentProcess, error) {
	return nil, errors.New("agent binary unavailable")
}

// A start that carries the queued message has not taken it until the message's prompt is admitted.
// If the agent then fails to start, the message must stay open: SAM's own delivery of it is taken
// later, instead of being answered "duplicate" for a turn that never ran.
func TestAQueuedMessageWhoseStartFailsIsDeliveredLater(t *testing.T) {
	modelPrompts := make(chan json.RawMessage, 4)
	releaseModel := make(chan struct{})
	close(releaseModel)
	f := newWakePromptFixture(t, false, modelPrompts, releaseModel)
	s := f.server
	restoreWakePromptFixture(t, s, false)
	s.acpConfig.ProcessLauncher = failingStartLauncher{}

	const message = "Did CI pass? Fix it if not."
	response := nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1",
		"/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{
			"protocolVersion": 1, "deliveryId": "follow-up", "messageId": "message-1", "queuedPrompt": true,
			"agentType": "openai-codex", "initialPrompt": message, "settingsResolved": true,
			"injectedInstructions": "Resume this conversation from the persisted transcript.",
		})
	if response.Code != http.StatusAccepted {
		t.Fatalf("start=%d %s", response.Code, response.Body)
	}
	s.sessionHostMu.Lock()
	host := s.sessionHosts["workspace-1:agent-1"]
	s.sessionHostMu.Unlock()
	waitUntil(t, func() bool { return host.Status() == acp.HostError }, "the failed agent start")
	receipt, err := s.store.GetPromptDelivery("workspace-1", "agent-1", "follow-up", s.executionRuntimeID)
	if err != nil || receipt.State != persistence.PromptReceiptAccepted || receipt.CompletedAt != nil {
		t.Fatalf("a message whose start failed must stay open: %+v %v", receipt, err)
	}

	// SAM's delivery of the queued message, as it sends it, is refused as not ready (it retries),
	// never answered "duplicate" for a turn that did not run.
	deliver := func() *httptest.ResponseRecorder {
		return nodeManagementPOST(t, s, s.handleSendPrompt, "workspace-1", "agent-1",
			"/workspaces/workspace-1/agent-sessions/agent-1/prompt",
			map[string]any{"protocolVersion": 1, "deliveryId": "follow-up", "messageId": "message-1", "prompt": message})
	}
	if response = deliver(); response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), `"not_ready"`) {
		t.Fatalf("delivery while the agent is down = %d %s, want 409 not_ready", response.Code, response.Body)
	}

	// With the receipt open, the same delivery to a ready agent is taken and runs once; that path is
	// TestAPromptWhoseTurnCannotBeSavedIsRefusedAndTakenLater. Nothing ran here.
	select {
	case raw := <-modelPrompts:
		t.Fatalf("a turn ran although the agent never started: %s", raw)
	default:
	}
}

// The same queued start sent again while the first is still starting its agent (its 202 was lost)
// is answered as the first was and starts nothing more: a second start would find the first one's
// agent selection under way and report a failed start for a chat that is starting normally. Once
// the message is taken, a repeat is a duplicate.
func TestAQueuedStartSentAgainWhileItsAgentStartsIsOneStart(t *testing.T) {
	modelPrompts := make(chan json.RawMessage, 4)
	releaseModel := make(chan struct{})
	close(releaseModel)
	f := newWakePromptFixture(t, false, modelPrompts, releaseModel)
	s := f.server
	restoreWakePromptFixture(t, s, false)
	// Agent selection is held at its credential fetch, outside the host's lock, with the host starting.
	entered, gate := make(chan struct{}, 4), make(chan struct{})
	openGate := sync.OnceFunc(func() { close(gate) })
	t.Cleanup(openGate)
	hold := func() {
		entered <- struct{}{}
		<-gate
	}
	f.onAgentKey.Store(&hold)

	const message = "Did CI pass? Fix it if not."
	start := func() *httptest.ResponseRecorder {
		return nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1",
			"/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{
				"protocolVersion": 1, "deliveryId": "follow-up", "messageId": "message-1", "queuedPrompt": true,
				"agentType": "openai-codex", "initialPrompt": message, "settingsResolved": true,
				"injectedInstructions": "Resume this conversation from the persisted transcript.",
			})
	}
	if response := start(); response.Code != http.StatusAccepted {
		t.Fatalf("start=%d %s", response.Code, response.Body)
	}
	select {
	case <-entered: // the first start is selecting its agent, and is held there
	case <-time.After(5 * time.Second):
		t.Fatal("the start never began selecting its agent")
	}
	s.sessionHostMu.Lock()
	host := s.sessionHosts["workspace-1:agent-1"]
	s.sessionHostMu.Unlock()
	if status := host.Status(); status != acp.HostStarting {
		t.Fatalf("the held start left the host %s, want starting", status)
	}
	if response := start(); response.Code != http.StatusAccepted || !strings.Contains(response.Body.String(), `"accepted"`) {
		t.Fatalf("the repeated start = %d %s, want the first start's 202", response.Code, response.Body)
	}
	openGate()

	select {
	case raw := <-modelPrompts:
		if !strings.Contains(string(raw), message) {
			t.Fatalf("the first turn lost the message: %s", raw)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the queued message never reached the agent")
	}
	waitUntil(t, func() bool {
		receipt, err := s.store.GetPromptDelivery("workspace-1", "agent-1", "follow-up", s.executionRuntimeID)
		return err == nil && receipt.CompletedAt != nil && host.Status() == acp.HostReady
	}, "the turn to end")
	if len(entered) != 0 {
		t.Error("the agent was selected a second time")
	}
	s.eventMu.Lock()
	for _, event := range s.nodeEvents {
		if event.Type == "agent_session.start_failed" {
			t.Errorf("a start that went well was reported failed: %+v", event)
		}
	}
	s.eventMu.Unlock()
	select {
	case raw := <-modelPrompts:
		t.Fatalf("the queued message ran a second turn: %s", raw)
	default:
	}
	if response := start(); response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"duplicate"`) {
		t.Fatalf("a repeat after the message was taken = %d %s, want 200 duplicate", response.Code, response.Body)
	}
}

// captureLog sends slog output to a lockedLog for the rest of the test.
func captureLog(t *testing.T) *lockedLog {
	t.Helper()
	logs := &lockedLog{}
	previous := slog.Default()
	// slog.SetDefault also points the log package at the new handler; put both back.
	writer, flags, prefix := log.Writer(), log.Flags(), log.Prefix()
	slog.SetDefault(slog.New(slog.NewTextHandler(logs, nil)))
	t.Cleanup(func() {
		slog.SetDefault(previous)
		log.SetOutput(writer)
		log.SetFlags(flags)
		log.SetPrefix(prefix)
	})
	return logs
}

func startFailures(s *Server) int {
	s.eventMu.Lock()
	defer s.eventMu.Unlock()
	failed := 0
	for _, event := range s.nodeEvents {
		if event.Type == "agent_session.start_failed" {
			failed++
		}
	}
	return failed
}

// A start that finds another selection already starting the agent (here a direct SelectAgent, as
// the browser's select_agent, a restart resume or a restore make) did not select the agent itself.
// It waits for that selection: when the agent comes up, the start's own prompt runs and no failed
// start is reported; when it fails, the start reports the failure. That selection never sends the
// start's prompt, so leaving the prompt to it would lose it without a word.
func TestAStartWaitsForAnAgentSelectionItDidNotMake(t *testing.T) {
	for _, tc := range []struct {
		name       string
		ownerFails bool
	}{{"the selection brings the agent up", false}, {"the selection fails", true}} {
		t.Run(tc.name, func(t *testing.T) {
			logs := captureLog(t)
			modelPrompts := make(chan json.RawMessage, 4)
			releaseModel := make(chan struct{})
			close(releaseModel)
			f := newWakePromptFixture(t, false, modelPrompts, releaseModel)
			s := f.server
			restoreWakePromptFixture(t, s, false)
			// The chat's host as the browser's viewer gets it before it sends select_agent.
			session, ok := s.agentSessions.Get("workspace-1", "agent-1")
			if !ok {
				t.Fatal("no chat session")
			}
			host := s.getOrCreateSessionHost("workspace-1:agent-1", "workspace-1", "agent-1", session,
				s.workspaces["workspace-1"], "")
			if host == nil {
				t.Fatal("no session host")
			}
			entered, gate := make(chan struct{}, 4), make(chan struct{})
			openGate := sync.OnceFunc(func() { close(gate) })
			t.Cleanup(openGate)
			hold := func() {
				entered <- struct{}{}
				<-gate
			}
			f.onAgentKey.Store(&hold)

			ownerCtx, cancelOwner := context.WithCancel(context.Background())
			t.Cleanup(cancelOwner)
			ownerDone := make(chan struct{})
			go func() {
				defer close(ownerDone)
				host.SelectAgent(ownerCtx, "openai-codex")
			}()
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatal("the selection never began")
			}
			if status := host.Status(); status != acp.HostStarting {
				t.Fatalf("the held selection left the host %s, want starting", status)
			}

			const prompt = "Continue from the transcript."
			response := nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1",
				"/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{
					"agentType": "openai-codex", "initialPrompt": prompt, "settingsResolved": true,
				})
			if response.Code != http.StatusAccepted {
				t.Fatalf("start=%d %s", response.Code, response.Body)
			}
			waitUntil(t, func() bool {
				return len(logs.lines("Agent start waiting for the agent selection already in progress")) > 0
			}, "the start to wait for the selection in progress")
			if failed := startFailures(s); failed != 0 {
				t.Fatalf("the start reported %d failures while the selection was still running", failed)
			}

			if tc.ownerFails {
				cancelOwner() // the selection's credential fetch fails
			}
			openGate()
			<-ownerDone

			if tc.ownerFails {
				waitUntil(t, func() bool { return startFailures(s) == 1 }, "the start to report the failed selection")
				select {
				case raw := <-modelPrompts:
					t.Fatalf("a prompt reached an agent that never came up: %s", raw)
				default:
				}
				return
			}
			select {
			case raw := <-modelPrompts:
				if !strings.Contains(string(raw), prompt) {
					t.Fatalf("the first turn is not the start's prompt: %s", raw)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("the start's prompt never reached the agent")
			}
			waitUntil(t, func() bool { return host.Status() == acp.HostReady }, "the turn to end")
			if failed := startFailures(s); failed != 0 {
				t.Errorf("a start that went well was reported failed %d times", failed)
			}
			if len(entered) != 0 {
				t.Error("the agent was selected a second time")
			}
		})
	}
}

// SAM can send a chat's start twice in different shapes: the queued start carrying the person's
// message, and a plain start whose prompt is SAM's recovery text ("answer the latest queued
// follow-up message"), for example a resend after its capability lookup failed. Whichever arrives
// first and selects the agent, the message must be answered once: the plain start leaves the chat
// to the queued start, and no failed start is reported.
//
// When the queued start selects the agent, the waiting plain start can find the agent ready (the
// queued start has not admitted its message yet, so it leaves the chat to it) or already prompting
// (it stops at its status check). Both are correct, so that order waits for the plain start's
// receipt to end, which both paths do, and does not depend on which one ran. Telling them apart
// would need a pause point inside the queued start. The other order always reaches the
// leave-the-chat path, so it also waits for that log line and is the one that fails without it.
func TestAPlainStartLeavesAQueuedStartsMessageToIt(t *testing.T) {
	for _, tc := range []struct {
		name        string
		queuedFirst bool
	}{{"the queued start selects the agent", true}, {"the plain start selects the agent", false}} {
		t.Run(tc.name, func(t *testing.T) {
			logs := captureLog(t)
			modelPrompts := make(chan json.RawMessage, 4)
			// The model holds its answer until the plain start has ended, as a real turn outlasts the
			// moments the starts take: a plain start that comes back after the queued turn has ended is
			// backlog case 8 (tasks/backlog/2026-12-30-start-admission-windows.md), not this test.
			releaseModel := make(chan struct{})
			answer := sync.OnceFunc(func() { close(releaseModel) })
			f := newWakePromptFixture(t, false, modelPrompts, releaseModel)
			t.Cleanup(answer) // registered after the fixture, so it runs before the fixture's shutdown
			s := f.server
			restoreWakePromptFixture(t, s, false)
			entered, gate := make(chan struct{}, 4), make(chan struct{})
			openGate := sync.OnceFunc(func() { close(gate) })
			t.Cleanup(openGate)
			hold := func() {
				entered <- struct{}{}
				<-gate
			}
			f.onAgentKey.Store(&hold)

			const message = "Did CI pass? Fix it if not."
			const recovery = "Answer the latest queued follow-up message."
			queued := func() {
				response := nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1",
					"/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{
						"protocolVersion": 1, "deliveryId": "follow-up", "messageId": "message-1", "queuedPrompt": true,
						"agentType": "openai-codex", "initialPrompt": message, "settingsResolved": true,
						"injectedInstructions": "Resume this conversation from the persisted transcript.",
					})
				if response.Code != http.StatusAccepted {
					t.Fatalf("queued start=%d %s", response.Code, response.Body)
				}
			}
			plain := func() {
				response := nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1",
					"/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{
						"protocolVersion": 1, "deliveryId": "recovery-start",
						"agentType": "openai-codex", "initialPrompt": recovery, "settingsResolved": true,
						"injectedInstructions": "Call get_instructions first.",
					})
				if response.Code != http.StatusAccepted {
					t.Fatalf("plain start=%d %s", response.Code, response.Body)
				}
			}
			first, second := plain, queued
			if tc.queuedFirst {
				first, second = queued, plain
			}
			first()
			select {
			case <-entered:
			case <-time.After(5 * time.Second):
				t.Fatal("the first start never began selecting its agent")
			}
			second()
			waitUntil(t, func() bool {
				return len(logs.lines("Agent start waiting for the agent selection already in progress")) > 0
			}, "the second start to wait for the first one's selection")
			openGate()

			select {
			case raw := <-modelPrompts:
				if !strings.Contains(string(raw), message) {
					t.Fatalf("the first turn is not the person's message: %s", raw)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("the queued message never reached the agent")
			}
			waitUntil(t, func() bool {
				receipt, err := s.store.GetPromptDelivery("workspace-1", "agent-1", "recovery-start", s.executionRuntimeID)
				return err == nil && receipt.CompletedAt != nil
			}, "the plain start to end without a turn")
			if !tc.queuedFirst {
				waitUntil(t, func() bool {
					return len(logs.lines("Agent start left to the queued start of this chat")) > 0
				}, "the plain start to leave the chat to the queued start")
			}
			answer()
			s.sessionHostMu.Lock()
			host := s.sessionHosts["workspace-1:agent-1"]
			s.sessionHostMu.Unlock()
			waitUntil(t, func() bool {
				receipt, err := s.store.GetPromptDelivery("workspace-1", "agent-1", "follow-up", s.executionRuntimeID)
				return err == nil && receipt.CompletedAt != nil && host.Status() == acp.HostReady
			}, "the queued turn to end")
			select {
			case raw := <-modelPrompts:
				t.Fatalf("a second turn ran: %s", raw)
			default:
			}
			if failed := startFailures(s); failed != 0 {
				t.Errorf("a start that went well was reported failed %d times", failed)
			}
			if len(entered) != 0 {
				t.Error("the agent was selected a second time")
			}
		})
	}
}
