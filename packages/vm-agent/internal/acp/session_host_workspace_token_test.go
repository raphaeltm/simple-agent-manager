package acp

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// slotHost builds a session host whose control plane counts agent-key requests and fails them, so a
// selection that gets past the workspace-token check stops at the credential step.
func slotHost(t *testing.T, requireWorkspaceToken bool, callbackToken string) (*SessionHost, *recordingErrorReporter, *atomic.Int32) {
	t.Helper()
	var agentKeyRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/agent-key") {
			agentKeyRequests.Add(1)
		}
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(server.Close)
	reporter := &recordingErrorReporter{}
	host := NewSessionHost(SessionHostConfig{
		GatewayConfig: GatewayConfig{
			ControlPlaneURL:       server.URL,
			WorkspaceID:           "ws-slot",
			SessionID:             "session-1",
			CallbackToken:         callbackToken,
			RequireWorkspaceToken: requireWorkspaceToken,
			HTTPClient:            server.Client(),
			ErrorReporter:         reporter,
		},
		MessageBufferSize: 100,
		ViewerSendBuffer:  32,
	})
	t.Cleanup(host.Stop)
	return host, reporter, &agentKeyRequests
}

// A machine slot's chat with no workspace token of its own refuses to start its agent, tells the
// chat why, and records the reason, before asking SAM for anything.
func TestSlotSessionHostWithoutWorkspaceTokenRefusesBeforeAgentKey(t *testing.T) {
	host, reporter, agentKeyRequests := slotHost(t, true, "")
	host.SelectAgent(context.Background(), "claude-code")

	if got := agentKeyRequests.Load(); got != 0 {
		t.Fatalf("agent-key requests = %d, want 0", got)
	}
	host.mu.RLock()
	status, statusErr := host.status, host.statusErr
	host.mu.RUnlock()
	if status != HostError || statusErr != errWorkspaceTokenMissing.Error() {
		t.Fatalf("status = %q / %q, want error with the missing-token reason", status, statusErr)
	}
	found := false
	for _, report := range reporter.reports {
		if report.level == "error" && report.context["step"] == workspaceTokenMissingStep {
			found = true
			if report.workspaceID != "ws-slot" || report.message != errWorkspaceTokenMissing.Error() {
				t.Fatalf("refusal report = %+v", report)
			}
		}
	}
	if !found {
		t.Fatalf("no %s refusal reported: %+v", workspaceTokenMissingStep, reporter.reports)
	}
}

// Controls: a slot chat with its token, and every other runtime with the check off, go on to ask for
// the agent key as before.
func TestSessionHostAsksForAgentKeyWhenTheWorkspaceTokenCheckPasses(t *testing.T) {
	for _, tc := range []struct {
		name    string
		require bool
		token   string
	}{
		{"slot with its workspace token", true, "workspace-token"},
		{"check off", false, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			host, reporter, agentKeyRequests := slotHost(t, tc.require, tc.token)
			host.SelectAgent(context.Background(), "claude-code")
			if got := agentKeyRequests.Load(); got == 0 {
				t.Fatalf("agent key was never requested")
			}
			for _, report := range reporter.reports {
				if report.context["step"] == workspaceTokenMissingStep {
					t.Fatalf("refused although the check passes: %+v", report)
				}
			}
		})
	}
}
