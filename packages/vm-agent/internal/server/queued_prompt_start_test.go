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
	}{
		{"start carries the queued message", true, http.StatusOK, "duplicate"},
		{"plain versioned start (control)", false, http.StatusConflict, "conflict"},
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

			const message = "Did CI pass? Fix it if not."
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
				if !strings.Contains(string(raw), message) || !strings.Contains(string(raw), "persisted transcript") {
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
