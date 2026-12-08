package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"time"
)

// Only safe classifications leave this boundary. In particular neither upstream
// bodies nor URL/transport/JSON errors may reach boot logs (assets contain secrets).
type runtimeAssetsFetchError struct {
	category  string
	status    int
	attempts  int
	retryable bool
	cause     error
}

func (e *runtimeAssetsFetchError) Error() string {
	return fmt.Sprintf("runtime-assets %s (status=%d attempts=%d)", e.category, e.status, e.attempts)
}
func (e *runtimeAssetsFetchError) Unwrap() error { return e.cause }

func runtimeAssetsContextError(cause error, attempts int) *runtimeAssetsFetchError {
	category := "cancelled"
	if errors.Is(cause, context.DeadlineExceeded) {
		category = "budget_exhausted"
	}
	return &runtimeAssetsFetchError{category: category, attempts: attempts, cause: cause}
}

func (s *Server) fetchRuntimeAssetsResponse(ctx context.Context, endpoint, token string) (projectRuntimeAssetsPayload, error) {
	cfg := s.config.RuntimeAssetsRetry.WithDefaults()
	ctx, cancel := context.WithTimeout(ctx, cfg.Timeout)
	defer cancel()
	client := *s.controlPlaneHTTPClient(0)
	client.Timeout = cfg.AttemptTimeout
	// Do not forward credentials to redirects, even within the same origin.
	client.CheckRedirect = func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }
	attempts := 0
	delay := cfg.RetryDelay
	for {
		if err := ctx.Err(); err != nil {
			return projectRuntimeAssetsPayload{}, runtimeAssetsContextError(err, attempts)
		}
		attempts++
		payload, failure := fetchRuntimeAssetsAttempt(ctx, &client, endpoint, token)
		if err := ctx.Err(); err != nil {
			return projectRuntimeAssetsPayload{}, runtimeAssetsContextError(err, attempts)
		}
		if failure == nil {
			return payload, nil
		}
		failure.attempts = attempts
		slog.Warn("runtime_assets.fetch_failed", "category", failure.category, "status", failure.status, "attempt", attempts, "maxAttempts", cfg.MaxAttempts, "retryable", failure.retryable)
		if !failure.retryable || attempts >= cfg.MaxAttempts {
			return projectRuntimeAssetsPayload{}, failure
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return projectRuntimeAssetsPayload{}, runtimeAssetsContextError(ctx.Err(), attempts)
		case <-timer.C:
		}
		if delay < cfg.Timeout/2 {
			delay *= 2
		} else {
			delay = cfg.Timeout
		}
	}
}

func fetchRuntimeAssetsAttempt(ctx context.Context, client *http.Client, endpoint, token string) (projectRuntimeAssetsPayload, *runtimeAssetsFetchError) {
	empty := projectRuntimeAssetsPayload{}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return empty, &runtimeAssetsFetchError{category: "configuration"}
	}
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := client.Do(req)
	if err != nil {
		return empty, &runtimeAssetsFetchError{category: "transport", retryable: true}
	}
	defer res.Body.Close()
	// Classify before reading the body: an auth rejection must remain immediate
	// even if its body is slow or truncated. No failed response body is consumed.
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		category := "request_rejected"
		retry := res.StatusCode >= 500 && res.StatusCode <= 599
		if retry {
			category = "upstream_unavailable"
		}
		if res.StatusCode == 401 || res.StatusCode == 403 {
			category = "authorization_denied"
		}
		return empty, &runtimeAssetsFetchError{category: category, status: res.StatusCode, retryable: retry}
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 512*1024))
	if err != nil {
		return empty, &runtimeAssetsFetchError{category: "response_interrupted", retryable: true}
	}
	var payload projectRuntimeAssetsPayload
	if json.Unmarshal(body, &payload) != nil {
		return empty, &runtimeAssetsFetchError{category: "invalid_response"}
	}
	return payload, nil
}
