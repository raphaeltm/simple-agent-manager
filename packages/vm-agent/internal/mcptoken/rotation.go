// Package mcptoken swaps a chat's SAM MCP token for one of a workspace's new callback generation
// (POST /api/workspaces/:id/mcp-token/rotate). The VM agent rotates the tokens it holds after a
// restart or rebuild; on a person's own Linux machine or Mac the machine service holds them and rotates
// them itself. Both use this one client.
package mcptoken

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	neturl "net/url"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/callbackresponse"
)

// ResponseMaxBytes bounds how much of a rotation response is read.
const ResponseMaxBytes = 16 * 1024

// Outcome is what one rotation request achieved.
type Outcome int

const (
	Rotated Outcome = iota
	// Refused: SAM refused the request (a revoked callback token, an unknown MCP token, a gone
	// session). It can never succeed, so it is not retried (rule 54.13).
	Refused
	// TransientFailure: no answer from SAM about this token; retried within the attempt budget.
	TransientFailure
)

// Rotator rotates tokens with one control plane.
type Rotator struct {
	ControlPlaneURL string
	// Client returns the HTTP client for one request with the given timeout.
	Client      func(timeout time.Duration) *http.Client
	Timeout     time.Duration // one request
	MaxAttempts int
	RetryDelay  time.Duration // first delay between attempts; it doubles
}

// Rotate asks for a new-generation token in place of mcpToken, retrying transient failures with a
// doubling delay within MaxAttempts and ctx. Logs never contain token values.
func (r Rotator) Rotate(ctx context.Context, workspaceID, sessionID, callbackToken, mcpToken string) (string, bool) {
	delay := r.RetryDelay
	for attempt := 1; ; attempt++ {
		if ctx.Err() != nil {
			slog.Warn("SAM MCP token rotation budget exhausted; session keeps its revoked token",
				"workspace", workspaceID, "session", sessionID)
			return "", false
		}
		outcome, token, detail := r.Request(ctx, workspaceID, callbackToken, mcpToken)
		switch outcome {
		case Rotated:
			return token, true
		case Refused:
			slog.Warn("Control plane refused SAM MCP token rotation",
				"workspace", workspaceID, "session", sessionID, "detail", detail)
			return "", false
		}
		if attempt >= r.MaxAttempts {
			slog.Warn("SAM MCP token rotation failed; attempts exhausted",
				"workspace", workspaceID, "session", sessionID, "attempts", attempt, "detail", detail)
			return "", false
		}
		slog.Warn("SAM MCP token rotation failed; will retry",
			"workspace", workspaceID, "session", sessionID, "attempt", attempt, "detail", detail, "retryIn", delay.String())
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
		case <-timer.C:
		}
		delay *= 2
	}
}

// Request performs one rotation request. detail is a status/code summary for logs and never
// contains a token.
func (r Rotator) Request(ctx context.Context, workspaceID, callbackToken, mcpToken string) (outcome Outcome, token string, detail string) {
	endpoint := strings.TrimRight(r.ControlPlaneURL, "/") +
		"/api/workspaces/" + neturl.PathEscape(workspaceID) + "/mcp-token/rotate"
	body, err := json.Marshal(map[string]string{"mcpToken": mcpToken})
	if err != nil {
		return TransientFailure, "", "marshal request: " + err.Error()
	}
	reqCtx, cancel := context.WithTimeout(ctx, r.Timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return TransientFailure, "", "build request: " + err.Error()
	}
	req.Header.Set("Authorization", "Bearer "+callbackToken)
	req.Header.Set("Content-Type", "application/json")

	resp, err := r.Client(r.Timeout).Do(req)
	if err != nil {
		return TransientFailure, "", "request failed: " + err.Error()
	}
	defer resp.Body.Close()
	answer, readErr := callbackresponse.ReadAnswer(resp, ResponseMaxBytes)
	if readErr != nil {
		return TransientFailure, "", "status " + resp.Status + ": read response: " + readErr.Error()
	}

	var parsed struct {
		Token string `json:"token"`
		Error string `json:"error"`
	}
	parseErr := json.Unmarshal(answer.Body, &parsed)
	detail = "status " + resp.Status
	switch {
	case answer.SAMRefusal:
		detail += " " + parsed.Error
	case resp.StatusCode >= 400 && resp.StatusCode < 500 &&
		resp.StatusCode != http.StatusTooManyRequests && resp.StatusCode != http.StatusRequestTimeout:
		// Never log the body: an intermediary's page may reflect request data.
		detail += " (answer not recognised as SAM's)"
	}
	token = strings.TrimSpace(parsed.Token)
	return Classify(resp.StatusCode, token, answer.SAMRefusal, parseErr), token, detail
}

// Classify maps one rotation answer to an outcome. samRefusal is callbackresponse.ReadAnswer's
// verdict that SAM itself refused the request; a 4xx without it came from something in front of
// SAM and is retried within the rotation's attempt and time budget.
func Classify(status int, token string, samRefusal bool, parseErr error) Outcome {
	switch {
	case status == http.StatusOK && parseErr == nil && token != "":
		return Rotated
	case status == http.StatusOK:
		return TransientFailure // malformed success body
	case status == http.StatusTooManyRequests || status == http.StatusRequestTimeout || status >= 500:
		return TransientFailure
	case status >= 400 && samRefusal:
		// SAM refused (400/401/403/404/410): the callback token or MCP token was refused, the
		// session is gone, or the request can never succeed. Stop (rule 54.13).
		return Refused
	default:
		// Includes a 4xx that is not SAM's answer: retry.
		return TransientFailure
	}
}
