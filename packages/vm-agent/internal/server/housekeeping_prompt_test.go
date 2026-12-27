package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// SAM asks an idle agent what to keep before a sleep. The question goes through the ordinary
// prompt route, and a turn that fails there must not fail or park the finished work.
func TestHousekeepingPromptNeverFailsTheTask(t *testing.T) {
	limit := `{"code":-32603,"message":"Internal error","data":{"codexErrorInfo":"usageLimitExceeded","message":"You've hit your usage limit"}}`
	failure := `{"code":-32603,"message":"Internal error","data":{"message":"ordinary provider failure"}}`
	send := func(t *testing.T, housekeeping bool) func(*Server) {
		return func(s *Server) {
			validator, key := newWorkspaceCreateJWTValidator(t, "node-1")
			s.jwtValidator, s.executionRuntimeID, s.config.NodeID = validator, "runtime-1", "node-1"
			s.sessionHosts["workspace-1:agent-1"] = s.sessionHosts["workspace-1/agent-1"] // the route's key
			body := fmt.Sprintf(`{"protocolVersion":1,"deliveryId":"sleep-question-1","messageId":"message-1","prompt":"What do you need?","housekeeping":%t}`, housekeeping)
			req := httptest.NewRequest(http.MethodPost, "/workspaces/workspace-1/agent-sessions/agent-1/prompt", strings.NewReader(body))
			req.SetPathValue("workspaceId", "workspace-1")
			req.SetPathValue("sessionId", "agent-1")
			req.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, key, "node-1", "workspace-1"))
			req.Header.Set("X-SAM-Workspace-Id", "workspace-1")
			rec := httptest.NewRecorder()
			s.handleSendPrompt(rec, req)
			if rec.Code != http.StatusAccepted {
				t.Fatalf("prompt = %d %s, want it accepted", rec.Code, rec.Body.String())
			}
		}
	}
	for _, mode := range []string{config.TaskModeTask, config.TaskModeConversation} {
		for name, wire := range map[string]string{"Codex usage limit": limit, "error": failure} {
			t.Run(mode+"/"+name, func(t *testing.T) {
				body := runProviderWireThroughProductionHost(t, name, json.RawMessage(wire), time.Now(), mode, send(t, true))
				if len(body) != 1 || body["executionStep"] != "awaiting_followup" {
					t.Fatalf("callback = %v, want only that the agent is idle again", body)
				}
				// Control: the same turn of an ordinary message is still reported.
				ordinary := runProviderWireThroughProductionHost(t, name, json.RawMessage(wire), time.Now(), mode, send(t, false))
				if ordinary["errorMessage"] == nil {
					t.Fatalf("callback = %v, want the failure of an ordinary prompt reported", ordinary)
				}
			})
		}
	}
}
