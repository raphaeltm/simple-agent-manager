package acp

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

	"github.com/workspace/vm-agent/internal/callbackretry"
	"github.com/workspace/vm-agent/internal/config"
)

var errAgentCredentialMissing = errors.New("agent credential missing")

// ErrAgentCredentialUnavailable means the control plane could not answer. It is not
// evidence against the saved harness session, so restore must not discard that session.
var ErrAgentCredentialUnavailable = errors.New("agent credential temporarily unavailable")

// reportAgentError sends an agent error to boot-log and error reporter.
func (h *SessionHost) reportAgentError(agentType, step, message, detail string) {
	message = redactAgentDiagnosticText(message)
	detail = redactAgentDiagnosticText(detail)
	if h.config.BootLog != nil {
		h.config.BootLog.Log(step, "failed", fmt.Sprintf("[%s] %s", agentType, message), detail)
	}
	if h.config.ErrorReporter != nil {
		h.config.ErrorReporter.ReportError(
			fmt.Errorf("%s", message),
			"session-host",
			h.config.WorkspaceID,
			map[string]interface{}{
				"agentType": agentType,
				"step":      step,
				"detail":    detail,
			},
		)
	}
}

// diagnosticErrorMaxBytes bounds agent error text sent to the control plane.
const diagnosticErrorMaxBytes = 2048

// promptFailureDetail redacts before truncating, so a cut can never leave a
// token too short for the redaction patterns to recognise.
func promptFailureDetail(err error) string {
	return truncateToByteBudget(redactAgentDiagnosticText(err.Error()), diagnosticErrorMaxBytes)
}

func (h *SessionHost) reportLifecycle(level, message string, ctx map[string]interface{}) {
	if h.config.ErrorReporter == nil {
		return
	}
	switch level {
	case "error":
		h.config.ErrorReporter.ReportError(errors.New(message), "session-host", h.config.WorkspaceID, ctx)
	case "warn":
		h.config.ErrorReporter.ReportWarn(message, "session-host", h.config.WorkspaceID, ctx)
	default:
		// Lifecycle progress and success reports intentionally stay info-level;
		// expected degraded operations should pass "warn" and real failures "error".
		h.config.ErrorReporter.ReportInfo(message, "session-host", h.config.WorkspaceID, ctx)
	}
}

func (h *SessionHost) reportEvent(level, eventType, message string, detail map[string]interface{}) {
	if h.config.EventAppender != nil {
		h.config.EventAppender.AppendEvent(h.config.WorkspaceID, level, eventType, message, detail)
	}
}

// fetchAgentKey retrieves the decrypted agent credential from the control plane.
func (h *SessionHost) fetchAgentKey(ctx context.Context, agentType string) (*agentCredential, error) {
	policy := h.config.AgentCredentialRetry
	defaults := config.DefaultAgentCredentialRetry()
	if policy.InitialDelay <= 0 {
		policy.InitialDelay = defaults.InitialDelay
	}
	if policy.MaxDelay <= 0 {
		policy.MaxDelay = defaults.MaxDelay
	}
	if policy.MaxElapsed <= 0 {
		policy.MaxElapsed = defaults.MaxElapsed
	}
	if policy.MaxAttempts <= 0 {
		policy.MaxAttempts = defaults.MaxAttempts
	}
	// callbackretry checks elapsed time between attempts; this deadline also bounds
	// an in-flight request and a jittered sleep that would otherwise exceed it.
	ctx, cancel := context.WithTimeout(ctx, policy.MaxElapsed)
	defer cancel()
	requestTimeout := h.config.AgentCredentialRequestTimeout
	if requestTimeout <= 0 {
		requestTimeout = config.DefaultAgentCredentialRequestTimeout
	}
	var credential *agentCredential
	err := callbackretry.Do(ctx, policy, "agent credential lookup", func(ctx context.Context) error {
		if ctx.Err() != nil {
			return callbackretry.Permanent(ErrAgentCredentialUnavailable)
		}
		attemptCtx, finish := context.WithTimeout(ctx, requestTimeout)
		defer finish()
		var err error
		credential, err = h.fetchAgentKeyOnce(attemptCtx, agentType)
		if err != nil && !errors.Is(err, ErrAgentCredentialUnavailable) {
			return callbackretry.Permanent(err)
		}
		return err
	})
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return nil, fmt.Errorf("%w: retry deadline reached", ErrAgentCredentialUnavailable)
		}
		return nil, err
	}
	return credential, nil
}

func (h *SessionHost) fetchAgentKeyOnce(ctx context.Context, agentType string) (*agentCredential, error) {
	url := fmt.Sprintf("%s/api/workspaces/%s/agent-key", h.config.ControlPlaneURL, h.config.WorkspaceID)

	body, err := json.Marshal(struct {
		AgentType      string `json:"agentType"`
		AgentSessionID string `json:"agentSessionId,omitempty"`
	}{
		AgentType:      agentType,
		AgentSessionID: h.config.SessionID,
	})
	if err != nil {
		return nil, fmt.Errorf("failed to marshal request: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, "POST", url, byteReader(body))
	if err != nil {
		return nil, fmt.Errorf("failed to create request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+h.callbackToken())

	resp, err := h.httpClient().Do(req)
	if err != nil {
		// Transport errors can quote credential-bearing addresses. Only this static
		// classification enters callbackretry's logs or the restore response.
		return nil, ErrAgentCredentialUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 500 {
		return nil, fmt.Errorf("%w (HTTP %d)", ErrAgentCredentialUnavailable, resp.StatusCode)
	}

	if resp.StatusCode == http.StatusNotFound {
		var apiError struct {
			Code    string `json:"error"`
			Message string `json:"message"`
		}
		if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&apiError); err == nil &&
			apiError.Code == "NOT_FOUND" && apiError.Message == "Agent credential not found" {
			return nil, fmt.Errorf("%w for %s", errAgentCredentialMissing, agentType)
		}
		return nil, fmt.Errorf("control plane returned status %d", resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("control plane returned status %d", resp.StatusCode)
	}

	var result struct {
		APIKey               string           `json:"apiKey"`
		CredentialKind       string           `json:"credentialKind"`
		CredentialSource     string           `json:"credentialSource"`
		CredentialReference  string           `json:"credentialReference"`
		CredentialGeneration int64            `json:"credentialGeneration"`
		CredentialProvider   string           `json:"credentialProvider"`
		ProviderMode         string           `json:"providerMode"`
		InferenceConfig      *inferenceConfig `json:"inferenceConfig,omitempty"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		if ctx.Err() != nil || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, ErrAgentCredentialUnavailable
		}
		return nil, fmt.Errorf("failed to decode response: %w", err)
	}

	// Allow empty APIKey when inferenceConfig is present (platform AI proxy path).
	if result.APIKey == "" && result.InferenceConfig == nil {
		return nil, fmt.Errorf("control plane returned an incomplete agent credential response")
	}

	if result.CredentialKind == "" {
		result.CredentialKind = "api-key"
	}

	return &agentCredential{
		credential:           result.APIKey,
		credentialKind:       result.CredentialKind,
		credentialSource:     result.CredentialSource,
		credentialReference:  result.CredentialReference,
		credentialGeneration: result.CredentialGeneration,
		credentialProvider:   result.CredentialProvider,
		providerMode:         result.ProviderMode,
		inferenceConfig:      result.InferenceConfig,
	}, nil
}

// fetchAgentSettings retrieves user's agent settings from the control plane.
func (h *SessionHost) fetchAgentSettings(ctx context.Context, agentType string) *agentSettingsPayload {
	url := fmt.Sprintf("%s/api/workspaces/%s/agent-settings", h.config.ControlPlaneURL, h.config.WorkspaceID)

	body, err := json.Marshal(map[string]string{"agentType": agentType})
	if err != nil {
		slog.Warn("Failed to marshal agent settings request", "error", err)
		return nil
	}

	req, err := http.NewRequestWithContext(ctx, "POST", url, byteReader(body))
	if err != nil {
		slog.Warn("Failed to create agent settings request", "error", err)
		return nil
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+h.callbackToken())

	resp, err := h.httpClient().Do(req)
	if err != nil {
		slog.Warn("Failed to fetch agent settings", "error", err)
		return nil
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		slog.Warn("Agent settings returned non-OK status, using defaults",
			"statusCode", resp.StatusCode,
			"responseBody", string(respBody),
			"url", url,
			"workspaceId", h.config.WorkspaceID,
			"agentType", agentType)
		return nil
	}

	var result agentSettingsPayload
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		slog.Warn("Failed to decode agent settings", "error", err)
		return nil
	}

	slog.Info("Fetched agent settings from control plane",
		"model", result.Model,
		"permissionMode", result.PermissionMode,
		"opencodeProvider", result.OpencodeProvider,
		"opencodeBaseURL", result.OpencodeBaseURL,
		"workspaceId", h.config.WorkspaceID,
		"agentType", agentType)
	return &result
}

// activityPayload is the enhanced JSON body sent to the control plane.
type activityPayload struct {
	Activity              string  `json:"activity"`
	NodeID                string  `json:"nodeId"`
	PromptStartedAt       *int64  `json:"promptStartedAt,omitempty"`
	AgentType             string  `json:"agentType,omitempty"`
	RestartCount          int     `json:"restartCount"`
	StatusError           *string `json:"statusError,omitempty"`
	RuntimeWorkState      string  `json:"runtimeWorkState,omitempty"`
	RuntimeWorkCount      *int    `json:"runtimeWorkCount,omitempty"`
	RuntimeWorkSource     string  `json:"runtimeWorkSource,omitempty"`
	RuntimeWorkProgressAt *int64  `json:"runtimeWorkProgressAt,omitempty"`
	// SteeringSupported is whether the loaded adapter can take input mid-turn.
	// Omitted until the adapter's ACP initialize has run.
	SteeringSupported *bool `json:"steeringSupported,omitempty"`
}

type activityReportRequest struct {
	activity      string
	url           string
	callbackToken string
	payload       activityPayload
}

type activityReportSnapshot struct {
	Activity                 string
	NodeID                   string
	PromptStartedAt          int64
	HasPromptStartedAt       bool
	AgentType                string
	RestartCount             int
	StatusError              string
	HasStatusError           bool
	RuntimeWorkState         string
	RuntimeWorkCount         int
	HasRuntimeWorkCount      bool
	RuntimeWorkSource        string
	RuntimeWorkProgressAt    int64
	HasRuntimeWorkProgressAt bool
	SteeringSupported        bool
	HasSteeringSupported     bool
}

func activityReportSnapshotFromPayload(payload activityPayload) activityReportSnapshot {
	snapshot := activityReportSnapshot{
		Activity:          payload.Activity,
		NodeID:            payload.NodeID,
		AgentType:         payload.AgentType,
		RestartCount:      payload.RestartCount,
		RuntimeWorkState:  payload.RuntimeWorkState,
		RuntimeWorkSource: payload.RuntimeWorkSource,
	}
	if payload.PromptStartedAt != nil {
		snapshot.PromptStartedAt = *payload.PromptStartedAt
		snapshot.HasPromptStartedAt = true
	}
	if payload.StatusError != nil {
		snapshot.StatusError = *payload.StatusError
		snapshot.HasStatusError = true
	}
	if payload.RuntimeWorkCount != nil {
		snapshot.RuntimeWorkCount = *payload.RuntimeWorkCount
		snapshot.HasRuntimeWorkCount = true
	}
	if payload.RuntimeWorkProgressAt != nil {
		snapshot.RuntimeWorkProgressAt = *payload.RuntimeWorkProgressAt
		snapshot.HasRuntimeWorkProgressAt = true
	}
	if payload.SteeringSupported != nil {
		snapshot.SteeringSupported = *payload.SteeringSupported
		snapshot.HasSteeringSupported = true
	}
	return snapshot
}

// reportActivity sends a durable activity signal to the control plane.
// Prompting reports stay cheap because the periodic re-report loop self-heals
// missed starts; terminal/error reports use a larger retry budget.
// activity should be "prompting", "idle", "recovering", or "error".
func (h *SessionHost) reportActivity(activity string) {
	request, ok := h.prepareActivityReport(activity)
	if !ok {
		return
	}
	go h.sendActivityReport(request)
}

// ReportCurrentActivity tells SAM what this host is doing now. Opening a saved conversation reports
// "recovering" and nothing more, because the caller usually sends a prompt next. A caller that sends
// none must close that state itself, or SAM shows the chat as working and holds back its messages.
func (h *SessionHost) ReportCurrentActivity() {
	h.reportActivity(h.activityForHarnessWork())
}

func (h *SessionHost) reportCoalescedHarnessActivity() {
	request, ok := h.prepareActivityReport(h.activityForHarnessWork())
	if !ok {
		return
	}
	if h.successfulActivityReportMatches(request.payload) {
		return
	}
	h.sendActivityReport(request)
}

func (h *SessionHost) prepareActivityReport(activity string) (activityReportRequest, bool) {
	// h.config fields are immutable after construction — no lock needed.
	projectID := h.config.ProjectID
	nodeID := h.config.NodeID
	controlPlaneURL := h.config.ControlPlaneURL
	callbackToken := h.callbackToken()
	sessionID := h.config.SessionID

	if projectID == "" || nodeID == "" || controlPlaneURL == "" || sessionID == "" {
		slog.Debug("reportActivity: skipping, missing config",
			"hasProjectID", projectID != "",
			"hasNodeID", nodeID != "",
			"hasControlPlaneURL", controlPlaneURL != "",
			"hasSessionID", sessionID != "")
		return activityReportRequest{}, false
	}

	// Snapshot state under read lock for the enhanced payload.
	h.mu.RLock()
	agentType := h.agentType
	restartCount := h.restartCount
	statusErr := h.statusErr
	steering := h.steering
	h.mu.RUnlock()

	payload := activityPayload{
		Activity:     activity,
		NodeID:       nodeID,
		AgentType:    agentType,
		RestartCount: restartCount,
	}
	if steering.Known {
		supported := steering.Supported()
		payload.SteeringSupported = &supported
	}
	runtimeWork := h.harnessWorkSnapshot()
	if runtimeWork.Source != "" {
		payload.RuntimeWorkState = string(runtimeWork.State)
		payload.RuntimeWorkSource = runtimeWork.Source
		count := runtimeWork.Count
		payload.RuntimeWorkCount = &count
		if !runtimeWork.ProgressAt.IsZero() {
			progressAt := runtimeWork.ProgressAt.UnixMilli()
			payload.RuntimeWorkProgressAt = &progressAt
		}
	}
	if activity == "prompting" {
		if startedAt, ok := h.activePromptStartedAt(); ok {
			epoch := startedAt.UnixMilli()
			payload.PromptStartedAt = &epoch
		}
	}
	// Attach a redacted status error for prompting/error states so the control
	// plane can persist a useful failure reason without leaking credentials.
	if statusErr != "" && (activity == "prompting" || activity == "error") {
		redactedStatusErr := truncateString(redactAgentDiagnosticText(statusErr), diagnosticErrorMaxBytes)
		payload.StatusError = &redactedStatusErr
	}

	return activityReportRequest{
		activity: activity,
		url: strings.TrimRight(controlPlaneURL, "/") +
			"/api/projects/" + projectID + "/acp-sessions/" + sessionID + "/activity",
		callbackToken: callbackToken,
		payload:       payload,
	}, true
}

func (h *SessionHost) sendActivityReport(request activityReportRequest) bool {
	body, err := json.Marshal(request.payload)
	if err != nil {
		slog.Warn("reportActivity: marshal failed", "error", err)
		return false
	}

	maxAttempts, retryBackoff := h.activityReportRetryPolicy(request.activity)
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		statusCode, doErr := h.doActivityRequest(request.url, body, request.callbackToken)
		if doErr != nil {
			if attempt < maxAttempts {
				slog.Info("reportActivity: attempt failed, retrying", "attempt", attempt, "error", doErr)
				time.Sleep(retryBackoff)
				continue
			}
			slog.Warn("reportActivity: all attempts failed", "error", doErr)
			return false
		}
		if statusCode >= 500 && attempt < maxAttempts {
			slog.Info("reportActivity: server error, retrying", "status", statusCode)
			time.Sleep(retryBackoff)
			continue
		}
		if statusCode >= 400 {
			slog.Warn("reportActivity: non-2xx response", "status", statusCode)
			return false
		}
		h.recordSuccessfulActivityReport(request.payload)
		return true
	}
	return false
}

func (h *SessionHost) successfulActivityReportMatches(payload activityPayload) bool {
	snapshot := activityReportSnapshotFromPayload(payload)
	h.lastActivityReportMu.Lock()
	defer h.lastActivityReportMu.Unlock()
	return h.lastActivityReportSet && h.lastActivityReport == snapshot
}

func (h *SessionHost) recordSuccessfulActivityReport(payload activityPayload) {
	snapshot := activityReportSnapshotFromPayload(payload)
	h.lastActivityReportMu.Lock()
	h.lastActivityReport = snapshot
	h.lastActivityReportSet = true
	h.lastActivityReportMu.Unlock()
}

func (h *SessionHost) activityReportRetryPolicy(activity string) (int, time.Duration) {
	if activity == "prompting" {
		return 2, 500 * time.Millisecond
	}
	attempts := h.config.TerminalActivityReportAttempts
	if attempts <= 0 {
		attempts = 2
	}
	backoff := h.config.TerminalActivityReportBackoff
	if backoff <= 0 {
		backoff = 500 * time.Millisecond
	}
	return attempts, backoff
}

func (h *SessionHost) activityReportTimeout() time.Duration {
	timeout := h.config.ActivityReportTimeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	return timeout
}

// doActivityRequest performs a single HTTP POST attempt to the activity endpoint.
// Returns the HTTP status code on success, or an error on network/request failure.
func (h *SessionHost) doActivityRequest(url string, body []byte, callbackToken string) (int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), h.activityReportTimeout())
	defer cancel()

	// bytes.NewReader is created fresh each call so the body is correctly
	// re-read on retry without needing to seek.
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+callbackToken)
	req.Header.Set("Content-Type", "application/json")

	resp, err := h.httpClient().Do(req)
	if err != nil {
		return 0, err
	}
	io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()

	return resp.StatusCode, nil
}
