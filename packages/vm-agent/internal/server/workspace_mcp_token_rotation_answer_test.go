package server

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/mcptoken"
)

func rotationAnswerServer(t *testing.T, answer controlPlaneAnswer, answerAttempts int) (*Server, *generationControlPlane, string) {
	t.Helper()
	current := generationTestToken(t, generationTestWorkspace, "workspace", "gen-b", time.Hour)
	s, _, finish, cp := newGenerationServer(t, "stopped", current)
	t.Cleanup(func() { finish(errors.New("test complete")) })
	s.sessionMcpServers[generationTestWorkspace+":s1"] = []acp.McpServerEntry{
		{URL: "https://api.example.com/mcp", Token: "old-1", Name: acp.SamMcpServerName},
	}
	cp.respond = func(int, string) (int, string) { return http.StatusOK, `{"token":"new-1"}` }
	cp.rawRespond = func(w http.ResponseWriter, attempt int) bool {
		if attempt > answerAttempts {
			return false
		}
		answer.write(w)
		return true
	}
	return s, cp, current
}

// An answer that is not SAM's must not abandon the sam-mcp token exchange: it is
// retried within the rotation's attempt budget and the exchange completes once
// SAM answers. Driven through the real rotation pass.
func TestSamMcpTokenRotation_AnswerNotFromSAMIsRetried(t *testing.T) {
	for _, answer := range intermediaryAnswers(mcptoken.ResponseMaxBytes) {
		t.Run(answer.name, func(t *testing.T) {
			s, cp, current := rotationAnswerServer(t, answer, 1)
			s.rotateWorkspaceSamMcpTokens(generationTestWorkspace, current)
			if got := len(cp.rotationRequests()); got != 2 {
				t.Fatalf("rotation requests = %d, want a retry after the intermediary's answer", got)
			}
			if got := s.sessionMcpServers[generationTestWorkspace+":s1"][0].Token; got != "new-1" {
				t.Fatalf("sam-mcp token = %q, want the exchanged token", got)
			}
		})
	}
}

// SAM's own refusal still stops the exchange at once, and the session keeps its
// token: the control for the test above.
func TestSamMcpTokenRotation_SAMRefusalStops(t *testing.T) {
	for _, answer := range samRefusals() {
		t.Run(answer.name, func(t *testing.T) {
			s, cp, current := rotationAnswerServer(t, answer, 1)
			s.rotateWorkspaceSamMcpTokens(generationTestWorkspace, current)
			if got := len(cp.rotationRequests()); got != 1 {
				t.Fatalf("rotation requests = %d, want one: SAM refused", got)
			}
			if got := s.sessionMcpServers[generationTestWorkspace+":s1"][0].Token; got != "old-1" {
				t.Fatalf("a refused exchange replaced the token with %q", got)
			}
		})
	}
}

// An intermediary that never clears is still bounded by the attempt limit.
func TestSamMcpTokenRotation_PersistentIntermediaryStopsAtAttemptLimit(t *testing.T) {
	answer := intermediaryAnswers(mcptoken.ResponseMaxBytes)[0]
	s, cp, current := rotationAnswerServer(t, answer, 1<<30)
	s.rotateWorkspaceSamMcpTokens(generationTestWorkspace, current)
	if got := len(cp.rotationRequests()); got != s.config.McpTokenRotationMaxAttempts {
		t.Fatalf("rotation requests = %d, want %d", got, s.config.McpTokenRotationMaxAttempts)
	}
}

// Since #3307 SAM answers a repeated exchange whose replacement is not yet
// visible with its own 503. That is SAM's answer but not a refusal: the exchange
// must retry it and complete, as before.
func TestSamMcpTokenRotation_SAMReplacementNotYetVisibleIsRetried(t *testing.T) {
	answer := controlPlaneAnswer{
		name:        "SAM 503 replacement not yet visible",
		status:      http.StatusServiceUnavailable,
		contentType: "application/json",
		body:        `{"error":"SERVICE_UNAVAILABLE","message":"MCP token replacement not yet visible; retry"}`,
	}
	s, cp, current := rotationAnswerServer(t, answer, 1)
	s.rotateWorkspaceSamMcpTokens(generationTestWorkspace, current)
	if got := len(cp.rotationRequests()); got != 2 {
		t.Fatalf("rotation requests = %d, want a retry after SAM's 503", got)
	}
	if got := s.sessionMcpServers[generationTestWorkspace+":s1"][0].Token; got != "new-1" {
		t.Fatalf("sam-mcp token = %q, want the exchanged token", got)
	}
}
