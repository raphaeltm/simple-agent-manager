package acp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/workspace/vm-agent/internal/callbackretry"
	"github.com/workspace/vm-agent/internal/config"
)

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
		var syntaxErr *json.SyntaxError
		var typeErr *json.UnmarshalTypeError
		if ctx.Err() == nil && (errors.As(err, &syntaxErr) || errors.As(err, &typeErr)) {
			return nil, fmt.Errorf("failed to decode response: %w", err)
		}
		// Body read errors, including connection resets after HTTP 200, are temporary.
		return nil, ErrAgentCredentialUnavailable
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
