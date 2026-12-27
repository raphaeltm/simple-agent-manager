package server

import (
	"bytes"
	"log/slog"
	"net/http"
)

func (s *Server) postNodeIdentityCallback(url string, body []byte, token string) (*http.Response, error) {
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	return s.controlPlaneHTTPClient(0).Do(req)
}

// Both identity callbacks use the same authority check. Never include a raw
// rejection body in diagnostics: an intermediary may reflect sensitive data.
func (s *Server) nodeIdentityCallbackFailed(callback nodeIdentityCallback, resp *http.Response, token string, revision uint64) bool {
	if resp.StatusCode < 300 {
		return false
	}
	body := readAcpHeartbeatErrorBody(resp.Body)
	if isSAMNodeRejection(resp, body) {
		s.markControlPlaneCallbacksTerminalIfCurrent(callback, resp.StatusCode, token, revision)
	} else {
		slog.Warn("Node identity callback returned non-success status", "operation", callback.name, "statusCode", resp.StatusCode, "responseClass", "unrecognized_or_transient")
	}
	return true
}
