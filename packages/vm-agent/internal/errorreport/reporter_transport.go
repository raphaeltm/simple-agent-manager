package errorreport

import (
	"context"
	"fmt"
	"github.com/workspace/vm-agent/internal/callbackresponse"
	"io"
	"net/http"
)

type nonSAMNodeResponse struct{ status int }

func (e *nonSAMNodeResponse) Error() string {
	return fmt.Sprintf("unrecognized node callback response status=%d", e.status)
}

func permanentCallbackFailureStatus(status int) bool {
	switch status {
	case http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusGone:
		return true
	default:
		return false
	}
}

func terminalCallbackFailureStatus(status int) bool {
	switch status {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusGone:
		return true
	default:
		return false
	}
}

func (r *Reporter) handleArtifactFailure(row outboxRow, status int, response string, revision uint64, requestErr error) error {
	return r.handleReportFailure([]outboxRow{row}, status, response, revision, requestErr)
}

func (r *Reporter) token() string {
	r.stateMu.RLock()
	defer r.stateMu.RUnlock()
	return r.authToken
}

type requestBodyMetadata struct {
	length   int64
	checksum string
}

func (r *Reporter) doRequest(
	ctx context.Context,
	method, endpoint, token, contentType string,
	body io.Reader,
	metadata requestBodyMetadata,
) (int, string, uint64, error) {
	r.stateMu.RLock()
	revision := r.authRevision
	current := r.authToken == token
	r.stateMu.RUnlock()
	if !current || r.nodePaused.Load() {
		return 0, "", revision, fmt.Errorf("node callback delivery paused or replaced")
	}
	if r.terminalStopped() {
		return 0, "", revision, fmt.Errorf("callback resource is terminal")
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return 0, "", revision, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", contentType)
	if metadata.length >= 0 {
		req.ContentLength = metadata.length
	}
	if metadata.checksum != "" {
		req.Header.Set("X-Content-SHA256", metadata.checksum)
	}
	resp, err := r.client.Do(req)
	if err != nil {
		return 0, "", revision, err
	}
	defer resp.Body.Close()
	response, readErr := io.ReadAll(io.LimitReader(resp.Body, int64(r.config.ResponseMaxBytes)+1))
	if terminalCallbackFailureStatus(resp.StatusCode) && (readErr != nil || len(response) > r.config.ResponseMaxBytes || !callbackresponse.IsSAMRejection(resp, string(response))) {
		return resp.StatusCode, "", revision, &nonSAMNodeResponse{status: resp.StatusCode}
	}
	if readErr != nil {
		return resp.StatusCode, "", revision, readErr
	}
	if len(response) > r.config.ResponseMaxBytes {
		response = response[:r.config.ResponseMaxBytes]
	}
	return resp.StatusCode, string(response), revision, nil
}
