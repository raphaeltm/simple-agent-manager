package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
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
