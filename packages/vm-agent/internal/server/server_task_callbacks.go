package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/diagredact"
)

// makeTaskCompletionCallbackForSession binds initial startup failures to their
// actual agent session while keeping ordinary prompt completion behavior shared.
func (s *Server) makeTaskCompletionCallbackForSession(
	agentSessionID, controlPlaneURL, projectID, taskID, workspaceID, taskMode string,
	completion ...acp.PromptCompletionContext,
) func(stopReason string, promptErr error) {
	ordinary := s.makeTaskCompletionCallback(controlPlaneURL, projectID, taskID, workspaceID, taskMode, completion...)
	callbackURL := fmt.Sprintf("%s/api/projects/%s/tasks/%s/status/callback",
		strings.TrimRight(controlPlaneURL, "/"), projectID, taskID)
	return func(stopReason string, promptErr error) {
		if stopReason != agentStartupFailedStopReason {
			ordinary(stopReason, promptErr)
			return
		}
		reason := "Agent failed to start"
		if diagnosis := acp.ClassifyPromptError(promptErr); diagnosis != "" {
			reason += ": " + diagnosis
		}
		s.postTaskCallback(callbackURL, taskID, s.callbackTokenForWorkspace(workspaceID), map[string]interface{}{
			"toStatus": "failed", "reason": reason,
			"errorMessage":          agentStartupFailedStopReason,
			"startupAgentSessionId": agentSessionID,
			"priorPromptAccepted": priorPromptEvidence(func() bool {
				return s.priorPromptAccepted(workspaceID, agentSessionID)
			}),
		})
	}
}

// makeTaskCompletionCallback reports prompt outcomes without changing or publishing
// repository state. Commits, pushes and review requests are agent-directed.
// Successful turns leave the task running for follow-up messages.
//
// The callback reads the current server callback token when it fires so it can
// use refreshed credentials, while task/workspace ownership stays fixed in the
// closure.
func (s *Server) makeTaskCompletionCallback(
	controlPlaneURL, projectID, taskID, workspaceID, taskMode string,
	completion ...acp.PromptCompletionContext,
) func(stopReason string, promptErr error) {
	callbackURL := fmt.Sprintf("%s/api/projects/%s/tasks/%s/status/callback",
		strings.TrimRight(controlPlaneURL, "/"), projectID, taskID)

	return func(stopReason string, promptErr error) {
		if stopReason == acp.EvictedStopReason {
			// The eviction delivery owns this task's outcome: it reports the interrupted
			// work and the control plane resumes the conversation on another workspace.
			// Any status posted here would race it ("failed" stranded tasks on 2026-11-08).
			slog.Info("Prompt ended by workspace eviction; task status left to the eviction delivery",
				"taskId", taskID, "workspaceId", workspaceID)
			return
		}
		housekeeping := len(completion) == 1 && completion[0].Housekeeping
		if housekeeping && (promptErr != nil || stopReason == "error" || stopReason == fatalErrorStopReason) {
			// SAM asked this idle agent what to keep before a sleep. A question that ran into a usage
			// limit or an error must not fail or park the finished work.
			slog.Warn("Housekeeping prompt failed; task status unchanged", "taskId", taskID, "workspaceId", workspaceID, "stopReason", stopReason, "error", taskCallbackErrorMessage(promptErr))
			s.postTaskCallback(callbackURL, taskID, s.callbackTokenForWorkspace(workspaceID), awaitingFollowupCallbackBody(nil))
			return
		}
		if isPromptCancellation(stopReason, promptErr) {
			s.postTaskCallback(
				callbackURL,
				taskID,
				s.callbackTokenForWorkspace(workspaceID),
				awaitingFollowupCallbackBody(nil),
			)
			return
		}

		if body := runtimeContinuationCallbackBody(stopReason, promptErr, completion); body != nil {
			s.postTaskCallback(
				callbackURL,
				taskID,
				s.callbackTokenForWorkspace(workspaceID),
				body,
			)
			return
		}

		if limit := acp.ClassifyProviderLimit(promptErr, time.Now()); limit != nil {
			body := map[string]interface{}{"toStatus": "failed", "reason": "Provider usage limit rejected the prompt", "errorMessage": "provider_limit_reached"}
			if limit.AgentSessionID != "" {
				body["providerLimitAgentSessionId"] = limit.AgentSessionID
				body["providerLimitCredentialGeneration"] = limit.CredentialGeneration
				body["providerLimitPromptAttemptId"] = limit.PromptAttemptID
			}
			if limit.ResetsAt != nil {
				body["providerLimitResetsAt"] = *limit.ResetsAt
			}
			s.postTaskCallback(callbackURL, taskID, s.callbackTokenForWorkspace(workspaceID), body)
			return
		}

		if stopReason == fatalErrorStopReason {
			reason := "Agent prompt failed"
			errorMessage := taskCallbackErrorMessage(promptErr)
			s.postTaskCallback(callbackURL, taskID, s.callbackTokenForWorkspace(workspaceID), withPromptCompletionIdentity(map[string]interface{}{
				"toStatus":     "failed",
				"reason":       reason,
				"errorMessage": errorMessage,
			}, completion))
			return
		}

		if promptErr != nil || stopReason == "error" {
			if taskMode == config.TaskModeConversation {
				body := awaitingFollowupCallbackBody(nil)
				body["errorMessage"] = taskCallbackErrorMessage(promptErr)
				s.postTaskCallback(callbackURL, taskID, s.callbackTokenForWorkspace(workspaceID), withPromptCompletionIdentity(body, completion))
				return
			}

			reason := "Agent prompt failed"
			errorMessage := taskCallbackErrorMessage(promptErr)
			s.postTaskCallback(callbackURL, taskID, s.callbackTokenForWorkspace(workspaceID), withPromptCompletionIdentity(map[string]interface{}{
				"toStatus":     "failed",
				"reason":       reason,
				"errorMessage": errorMessage,
			}, completion))
			return
		}

		// Publication belongs to the agent. Sleep snapshots independently preserve
		// dirty work and local commits without changing the real index or branch.
		body := awaitingFollowupCallbackBody(nil)
		body["promptSucceeded"] = true
		if len(completion) == 1 {
			body["providerLimitAgentSessionId"] = completion[0].AgentSessionID
			body["providerLimitCredentialGeneration"] = completion[0].CredentialGeneration
			body["providerLimitPromptAttemptId"] = completion[0].PromptAttemptID
			body["promptStartedAt"] = completion[0].StartedAt
		}
		s.postTaskCallback(callbackURL, taskID, s.callbackTokenForWorkspace(workspaceID), body)
	}
}

func runtimeContinuationCallbackBody(stopReason string, promptErr error, completion []acp.PromptCompletionContext) map[string]interface{} {
	if stopReason == acp.PromptNotSentStopReason && errors.Is(promptErr, acp.ErrPromptNotSent) {
		// A local refusal is not a failed task or a successful turn. The runtime
		// owner still reports any actual startup/restart failure independently.
		body := awaitingFollowupCallbackBody(nil)
		body["errorMessage"] = acp.PromptNotSentErrorCode
		return withPromptCompletionIdentity(body, completion)
	}
	if stopReason == "recovered" || stopReason == "checkpoint_preempted" {
		return awaitingFollowupCallbackBody(nil)
	}
	return nil
}

// Fence ordinary terminal failures to the same immutable prompt source too.
func withPromptCompletionIdentity(body map[string]interface{}, completion []acp.PromptCompletionContext) map[string]interface{} {
	if len(completion) == 1 {
		body["providerLimitAgentSessionId"] = completion[0].AgentSessionID
		body["providerLimitCredentialGeneration"] = completion[0].CredentialGeneration
		body["providerLimitPromptAttemptId"] = completion[0].PromptAttemptID
	}
	return body
}

func isPromptCancellation(stopReason string, promptErr error) bool {
	return stopReason == "cancelled" || stopReason == "canceled"
}

func taskCallbackErrorMessage(promptErr error) string {
	if promptErr == nil {
		return ""
	}
	if errors.Is(promptErr, context.DeadlineExceeded) {
		return "agent_prompt_deadline_exceeded"
	}
	if errors.Is(promptErr, io.EOF) {
		return "agent_crash"
	}
	if reasonCode := acp.ClassifyPromptError(promptErr); reasonCode != "" {
		return reasonCode
	}
	if safePromptTimeoutMessage.MatchString(promptErr.Error()) {
		return promptErr.Error()
	}
	return "agent_prompt_failed"
}

func redactTaskCallbackDiagnosticText(text string) string {
	return diagredact.Text(text)
}

func awaitingFollowupCallbackBody(pushResult *gitPushResult) map[string]interface{} {
	body := map[string]interface{}{"executionStep": "awaiting_followup"}
	// Turn completion cannot observe an agent-directed publication outcome.
	if pushResult != nil {
		body["gitPushResult"] = map[string]interface{}{
			"pushed":                pushResult.Pushed,
			"commitSha":             pushResult.CommitSha,
			"branchName":            pushResult.BranchName,
			"prUrl":                 pushResult.PrURL,
			"prNumber":              pushResult.PrNumber,
			"hasUncommittedChanges": pushResult.HasUncommittedChanges,
			"error":                 pushResult.Error,
		}
	}
	return body
}

// postTaskCallback sends a JSON payload to the task status callback endpoint.
func (s *Server) postTaskCallback(callbackURL, taskID, token string, body map[string]interface{}) {
	if body["errorMessage"] != agentStartupFailedStopReason {
		s.postTaskCallbackAttempt(callbackURL, taskID, token, body, 0)
		return
	}
	// Startup cleanup is terminal activity. Reuse its configured delivery budget:
	// defaults allow 5 x 10s requests + 4 x 1s backoffs = at most 54s.
	attempts := config.DefaultACPTerminalActivityReportAttempts
	backoff := config.DefaultACPTerminalActivityReportBackoff
	timeout := config.DefaultACPActivityReportTimeout
	if s.config != nil {
		if s.config.ACPTerminalActivityReportAttempts > 0 {
			attempts = s.config.ACPTerminalActivityReportAttempts
		}
		if s.config.ACPTerminalActivityReportBackoff > 0 {
			backoff = s.config.ACPTerminalActivityReportBackoff
		}
		if s.config.ACPActivityReportTimeout > 0 {
			timeout = s.config.ACPActivityReportTimeout
		}
	}
	for attempt := 1; attempt <= attempts; attempt++ {
		if !s.postTaskCallbackAttempt(callbackURL, taskID, token, body, timeout) || attempt == attempts {
			return
		}
		timer := time.NewTimer(backoff)
		select {
		case <-s.done:
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

// Returns true only for retryable transport/server failure. Callers must bound retries.
func (s *Server) postTaskCallbackAttempt(callbackURL, taskID, token string, body map[string]interface{}, timeout time.Duration) bool {
	if s.controlPlaneCallbacksStopped() {
		slog.Warn("Task callback: terminal callback state latched, skipping", "taskId", taskID)
		return false
	}

	payload, err := json.Marshal(body)
	if err != nil {
		slog.Error("Task callback: marshal error", "error", err)
		return false
	}

	if token == "" {
		slog.Warn("Task callback: no callback token available, skipping")
		return false
	}

	req, err := http.NewRequest("POST", callbackURL, bytes.NewReader(payload))
	if err != nil {
		slog.Error("Task callback: request creation error", "error", err)
		return false
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := s.controlPlaneHTTPClient(timeout).Do(req)
	if err != nil {
		slog.Error("Task callback: request failed", "error", err, "url", callbackURL, "taskId", taskID)
		return true
	}
	defer resp.Body.Close()
	responseBody := readBoundedResponseBody(resp.Body)

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		slog.Info("Task callback sent", "taskId", taskID, "body", string(payload))
	} else if isTerminalControlPlaneCallbackStatus(resp.StatusCode) {
		// The task is gone, reassigned, or its workspace ended. That is final
		// for this task only; the node's other tasks keep reporting.
		slog.Warn("Task callback: terminal status for this task",
			"statusCode", resp.StatusCode,
			"taskId", taskID,
			"callbackURL", callbackURL,
			"responseBody", responseBody,
		)
	} else {
		slog.Error("Task callback: unexpected status",
			"statusCode", resp.StatusCode,
			"taskId", taskID,
			"callbackURL", callbackURL,
			"responseBody", responseBody,
		)
	}
	return resp.StatusCode >= http.StatusInternalServerError
}

const maxLoggedResponseBodyBytes int64 = 2048

func readBoundedResponseBody(body io.Reader) string {
	if body == nil {
		return ""
	}
	data, err := io.ReadAll(io.LimitReader(body, maxLoggedResponseBodyBytes))
	if err != nil {
		return fmt.Sprintf("<read error: %v>", err)
	}
	return strings.TrimSpace(string(data))
}

// gitPushResult holds the outcome of a git push attempt inside a workspace.
type gitPushResult struct {
	Pushed                bool
	CommitSha             string
	BranchName            string
	PrURL                 string
	PrNumber              int
	HasUncommittedChanges bool
	Error                 string
}
