package deploy

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// FetchAndApply fetches the apply payload from the control plane and applies it.
func (e *Engine) FetchAndApply(ctx context.Context, pendingSeq int64) error {
	// Hold admission across fetch: a pre-pause heartbeat must not apply a payload
	// it fetched before teardown after the disks have been unmounted.
	if !e.applyMu.TryLock() {
		return fmt.Errorf("apply in progress")
	}
	defer e.applyMu.Unlock()
	e.reportApplyEvent(ctx, &ApplyPayload{EnvironmentID: e.cfg.EnvironmentID, NodeID: e.cfg.NodeID, Seq: pendingSeq}, "info", "deployment.apply.fetch_started", "fetch_release", "fetching pending deployment release", nil)
	payload, err := e.fetchRelease(ctx, pendingSeq)
	if err != nil {
		return fmt.Errorf("fetch release seq=%d: %w", pendingSeq, err)
	}
	e.reportApplyEvent(ctx, payload, "info", "deployment.apply.fetch_completed", "fetch_release", "pending deployment release fetched", map[string]any{"artifactCount": len(payload.Artifacts)})
	return e.applyLocked(ctx, payload)
}

func (e *Engine) fetchRelease(ctx context.Context, seq int64) (*ApplyPayload, error) {
	requestURL, err := url.Parse(fmt.Sprintf("%s/api/nodes/%s/deploy-release",
		strings.TrimRight(e.cfg.ControlPlaneURL, "/"),
		url.PathEscape(e.cfg.NodeID),
	))
	if err != nil {
		return nil, fmt.Errorf("build release URL: %w", err)
	}
	query := requestURL.Query()
	query.Set("seq", fmt.Sprintf("%d", seq))
	query.Set("environmentId", e.cfg.EnvironmentID)
	requestURL.RawQuery = query.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, requestURL.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+e.getCallbackToken())

	resp, err := e.cfg.HTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("http request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("unexpected status %d: %s", resp.StatusCode, string(body))
	}

	var payload ApplyPayload
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return nil, fmt.Errorf("decode payload: %w", err)
	}
	return &payload, nil
}

func (e *Engine) fetchCurrentInterpolationEnv(ctx context.Context) (map[string]string, error) {
	if strings.TrimSpace(e.cfg.ControlPlaneURL) == "" || strings.TrimSpace(e.getCallbackToken()) == "" {
		return nil, nil
	}
	requestURL, err := url.Parse(fmt.Sprintf("%s/api/nodes/%s/deployment-env",
		strings.TrimRight(e.cfg.ControlPlaneURL, "/"),
		url.PathEscape(e.cfg.NodeID),
	))
	if err != nil {
		return nil, fmt.Errorf("build deployment env URL: %w", err)
	}
	query := requestURL.Query()
	query.Set("environmentId", e.cfg.EnvironmentID)
	requestURL.RawQuery = query.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, requestURL.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+e.getCallbackToken())

	resp, err := e.cfg.HTTPClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("http request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("unexpected status %d: %s", resp.StatusCode, string(body))
	}

	var payload DeploymentEnvResponse
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return nil, fmt.Errorf("decode deployment env: %w", err)
	}
	return payload.InterpolationEnv, nil
}
