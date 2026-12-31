package acp

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
)

// Prompt retry policy for transient provider errors, split from
// session_host_prompt.go (file size limit, .claude/rules/18).

func (h *SessionHost) shouldRetryPromptError(promptCtx context.Context, err error, attempt, totalAttempts int, accepted ...credentialAttribution) bool {
	if attempt >= totalAttempts {
		return false
	}
	if err == nil || promptCtx.Err() != nil {
		return false
	}
	if isCrashPromptError(err) {
		return false
	}
	if h.promptProviderLimit(err, accepted...) != nil {
		return false
	}
	// SAM's own AI usage limit is a 429 too, but no retry can succeed until the limit resets
	// or an administrator changes it (sam_usage_limit.go).
	if ClassifyPromptError(err) == samUsageLimitReason {
		return false
	}
	return isTransientProviderPromptError(err)
}

func (h *SessionHost) sleepBeforePromptRetry(ctx context.Context, delay time.Duration) error {
	if h.config.PromptRetrySleeper != nil {
		return h.config.PromptRetrySleeper(ctx, delay)
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (h *SessionHost) reportPromptRetry(
	sessionID acpsdk.SessionId,
	attempt, totalAttempts int,
	delay time.Duration,
	startedAt time.Time,
	err error,
) {
	errText := redactAgentDiagnosticText(err.Error())
	retryAttempt := attempt + 1
	maxRetries := totalAttempts - 1
	detail := map[string]interface{}{
		"acpSessionId":  string(sessionID),
		"failedAttempt": attempt,
		"retryAttempt":  retryAttempt,
		"totalAttempts": totalAttempts,
		"maxRetries":    maxRetries,
		"delay":         delay.String(),
		"duration":      time.Since(startedAt).String(),
		"error":         errText,
	}
	slog.Warn("ACP Prompt transient provider error; retrying",
		"attempt", attempt,
		"retryAttempt", retryAttempt,
		"totalAttempts", totalAttempts,
		"delay", delay,
		"error", errText,
	)
	h.reportLifecycle("warn", "ACP Prompt transient provider error; retrying", detail)
	h.reportEvent("warn", "agent_session.prompt_retry", "Retrying ACP prompt after transient provider error", detail)
}

func nextPromptRetryDelay(current, maxDelay time.Duration) time.Duration {
	if current <= 0 {
		current = DefaultPromptRetryInitialDelay
	}
	next := current * 2
	if next < current || next > maxDelay {
		return maxDelay
	}
	return next
}

func (h *SessionHost) promptWithTransientRetry(
	promptCtx context.Context,
	promptReq preparedPromptRequest,
	owner *promptAttempt,
	reqID json.RawMessage,
	info promptStartInfo,
	accepted ...credentialAttribution,
) (acpsdk.PromptResponse, error) {
	// Retrying is limited to hard Prompt() errors before an ACP response is
	// accepted. User-message persistence and synthetic broadcasts happen once
	// before this loop, so retries do not duplicate the user's prompt locally.
	maxRetries := h.config.PromptRetryMaxRetries
	if maxRetries < 0 {
		maxRetries = 0
	}
	totalAttempts := maxRetries + 1
	delay := h.config.PromptRetryInitialDelay
	if delay <= 0 {
		delay = DefaultPromptRetryInitialDelay
	}
	maxDelay := h.config.PromptRetryMaxDelay
	if maxDelay <= 0 {
		maxDelay = DefaultPromptRetryMaxDelay
	}
	if maxDelay < delay {
		maxDelay = delay
	}

	var resp acpsdk.PromptResponse
	var err error
	for attempt := 1; attempt <= totalAttempts; attempt++ {
		if attempt > 1 {
			if stateErr := h.checkPromptAgentState(promptCtx, promptReq, owner, reqID, info, err); stateErr != nil {
				h.finishRetiredProbe(stateErr, err, owner, reqID, info)
				return resp, stateErr
			}
		}
		resp, err = promptReq.acpConn.Prompt(promptCtx, acpsdk.PromptRequest{
			SessionId: promptReq.sessionID,
			Prompt:    promptReq.blocks,
		})
		if err == nil {
			return resp, nil
		}
		// Register disconnect recovery immediately. A filesystem probe here can
		// outlast the process monitor's exit grace and turn a recoverable crash
		// into a terminal active-prompt failure. Recovery checks state at startup.
		if isCrashPromptError(err) {
			return resp, err
		}
		if stateErr := h.checkPromptAgentState(promptCtx, promptReq, owner, reqID, info, err); stateErr != nil {
			h.finishRetiredProbe(stateErr, err, owner, reqID, info)
			return resp, stateErr
		}
		if !h.shouldRetryPromptError(promptCtx, err, attempt, totalAttempts, accepted...) {
			return resp, err
		}

		h.reportPromptRetry(promptReq.sessionID, attempt, totalAttempts, delay, info.startedAt, err)
		if sleepErr := h.sleepBeforePromptRetry(promptCtx, delay); sleepErr != nil {
			return resp, sleepErr
		}
		delay = nextPromptRetryDelay(delay, maxDelay)
	}
	return resp, err
}

func isTransientProviderPromptError(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	msg := strings.ToLower(err.Error())
	signals := []string{
		"api error: 529",
		"http 529",
		"status 529",
		"status_code\":529",
		"statuscode\":529",
		"overloaded_error",
		"overloaded",
		"api error: 500",
		"http 500",
		"status 500",
		"status_code\":500",
		"statuscode\":500",
		"api error: 502",
		"http 502",
		"status 502",
		"status_code\":502",
		"statuscode\":502",
		"rate_limit_error",
		"rate limit",
		"rate-limit",
		"too many requests",
		"api error: 429",
		"http 429",
		"status 429",
		"status_code\":429",
		"statuscode\":429",
		"api error: 503",
		"http 503",
		"status 503",
		"status_code\":503",
		"statuscode\":503",
		"api error: 504",
		"http 504",
		"status 504",
		"status_code\":504",
		"statuscode\":504",
		"service unavailable",
		"bad gateway",
		"gateway timeout",
		"temporarily unavailable",
		"temporarily_unavailable",
		"temporary unavailable",
		"temporary_unavailable",
	}
	for _, signal := range signals {
		if strings.Contains(msg, signal) {
			return true
		}
	}
	return false
}
