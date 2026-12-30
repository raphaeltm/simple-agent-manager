package server

import (
	"encoding/json"
	"errors"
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

// A start of the same chat in another shape (here SAM's plain start, sent when its capability
// lookup failed on a resend) arrives while the queued start is still selecting the agent. It did
// not select the agent itself, so it must not read the host's "starting" as its own failure: no
// failed start is reported and the queued start goes on to answer.
func TestAStartInAnotherShapeWhileTheAgentStartsIsNotAFailedStart(t *testing.T) {
	modelPrompts := make(chan json.RawMessage, 4)
	releaseModel := make(chan struct{})
	close(releaseModel)
	f := newWakePromptFixture(t, false, modelPrompts, releaseModel)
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
	queued := nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1",
		"/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{
			"protocolVersion": 1, "deliveryId": "follow-up", "messageId": "message-1", "queuedPrompt": true,
			"agentType": "openai-codex", "initialPrompt": message, "settingsResolved": true,
			"injectedInstructions": "Resume this conversation from the persisted transcript.",
		})
	if queued.Code != http.StatusAccepted {
		t.Fatalf("queued start=%d %s", queued.Code, queued.Body)
	}
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the start never began selecting its agent")
	}
	s.sessionHostMu.Lock()
	host := s.sessionHosts["workspace-1:agent-1"]
	s.sessionHostMu.Unlock()
	if status := host.Status(); status != acp.HostStarting {
		t.Fatalf("the held start left the host %s, want starting", status)
	}
	plain := nodeManagementPOST(t, s, s.handleStartAgentSession, "workspace-1", "agent-1",
		"/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{
			"agentType": "openai-codex", "initialPrompt": "Continue from the transcript.", "settingsResolved": true,
		})
	if plain.Code != http.StatusAccepted {
		t.Fatalf("plain start=%d %s", plain.Code, plain.Body)
	}
	// Let the plain start reach its agent selection and return from it while the first still holds
	// it. The plain start leaves no observable mark on that path once fixed, so this waits; with the
	// guard removed the test failed 5 of 5 runs, and passed 8 of 8 with it.
	time.Sleep(200 * time.Millisecond)
	openGate()

	select {
	case raw := <-modelPrompts:
		if !strings.Contains(string(raw), message) {
			t.Fatalf("the first turn lost the queued message: %s", raw)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the queued message never reached the agent")
	}
	waitUntil(t, func() bool {
		receipt, err := s.store.GetPromptDelivery("workspace-1", "agent-1", "follow-up", s.executionRuntimeID)
		return err == nil && receipt.CompletedAt != nil && host.Status() == acp.HostReady
	}, "the queued turn to end")
	if len(entered) != 0 {
		t.Error("the agent was selected a second time")
	}
	s.eventMu.Lock()
	defer s.eventMu.Unlock()
	for _, event := range s.nodeEvents {
		if event.Type == "agent_session.start_failed" {
			t.Errorf("a start that went well was reported failed: %+v", event)
		}
	}
}
