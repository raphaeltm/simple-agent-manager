package server

import (
	"encoding/json"
	"log/slog"
	"mime"
	"net/http"
	"strings"

	"github.com/workspace/vm-agent/internal/messagereport"
)

// nodeIdentityCallback names a callback about the node itself. Only these may
// stop control-plane delivery for the whole node.
//
// Every other callback is about one project, task or workspace hosted here, and
// a terminal answer about one of those says nothing about the others sharing
// the machine. On 2026-09-25 a 410 for a single drained project's ACP heartbeat
// silenced heartbeats, error reports and all fourteen workspaces' transcripts
// on a live node for seven hours. The type is a struct so a per-resource caller
// cannot convert a string literal into it by accident.
type nodeIdentityCallback struct{ name string }

var (
	nodeReadyCallback     = nodeIdentityCallback{name: "node_ready"}
	nodeHeartbeatCallback = nodeIdentityCallback{name: "node_heartbeat"}
)

func isTerminalControlPlaneCallbackStatus(statusCode int) bool {
	switch statusCode {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusGone:
		return true
	default:
		return false
	}
}

// Match the existing SAM AppError JSON contract (worker-core/src/errors.ts).
// A status alone is not evidence of revocation: intermediaries also return 403.
// TLS authenticates the endpoint; this recognizes SAM's application response,
// not a signature and not a rule based on Cloudflare-specific page text.
func isSAMNodeRejection(resp *http.Response, body string) bool {
	expected := map[int]string{http.StatusUnauthorized: "UNAUTHORIZED", http.StatusForbidden: "FORBIDDEN", http.StatusNotFound: "NOT_FOUND", http.StatusGone: "GONE"}[resp.StatusCode]
	if expected == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		return false
	}
	var rejection struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	return json.Unmarshal([]byte(body), &rejection) == nil && rejection.Error == expected && strings.TrimSpace(rejection.Message) != ""
}

func (s *Server) controlPlaneCallbacksStopped() bool {
	if s == nil {
		return true
	}
	return s.callbacksTerminal.Load()
}

// A rejection for a superseded credential cannot stop repaired delivery.
func (s *Server) markControlPlaneCallbacksTerminalIfCurrent(callback nodeIdentityCallback, statusCode int, token string, revision uint64) {
	s.nodeCallbackMu.Lock()
	defer s.nodeCallbackMu.Unlock()
	if s.getCallbackToken() != token || s.callbackRevision != revision {
		return
	}
	s.markControlPlaneCallbacksTerminalLocked(callback, statusCode)
}

// markControlPlaneCallbacksTerminal records that the control plane has disowned
// this node: it rejected the node's own identity (401/403) or reports the node
// gone (404/410). Nothing the node sends can succeed after that, so every
// callback loop pauses until an authenticated management repair restores identity.
func (s *Server) markControlPlaneCallbacksTerminal(callback nodeIdentityCallback, statusCode int) {
	if s == nil {
		return
	}
	s.nodeCallbackMu.Lock()
	defer s.nodeCallbackMu.Unlock()
	s.markControlPlaneCallbacksTerminalLocked(callback, statusCode)
}

func (s *Server) markControlPlaneCallbacksTerminalLocked(callback nodeIdentityCallback, statusCode int) {
	if !s.callbacksTerminal.CompareAndSwap(false, true) {
		return
	}

	slog.Warn("control-plane callbacks returned terminal status; stopping callback retries",
		"operation", callback.name,
		"statusCode", statusCode,
	)
	if s.errorReporter != nil {
		s.errorReporter.PauseNodeCallbacks()
	}
	s.disableMessageReportersForTerminalCallbacks(callback, statusCode)
}

func (s *Server) disableMessageReportersForTerminalCallbacks(callback nodeIdentityCallback, statusCode int) {
	s.messageReportersMu.RLock()
	reporters := make(map[string]*messagereport.Reporter, len(s.messageReporters))
	for workspaceID, reporter := range s.messageReporters {
		reporters[workspaceID] = reporter
	}
	s.messageReportersMu.RUnlock()

	for workspaceID, reporter := range reporters {
		reporter.PauseNodeCallbacks()
		slog.Warn("message reporter disabled after terminal control-plane callback",
			"workspaceId", workspaceID,
			"operation", callback.name,
			"statusCode", statusCode,
		)
	}
}
