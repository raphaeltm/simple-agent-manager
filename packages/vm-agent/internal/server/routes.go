// Package server provides HTTP route handlers.
package server

import (
	"encoding/json"
	"net/http"
	"regexp"
)

// handleHealth handles the health check endpoint.
// This endpoint is unauthenticated (used for monitoring/liveness checks),
// so it MUST NOT expose workspace IDs or other sensitive data.
func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	response := map[string]interface{}{
		"status": "healthy",
	}
	writeJSON(w, http.StatusOK, response)
}

func writeJSON(w http.ResponseWriter, status int, data interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

// writeError writes an error response.
func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{
		"error": message,
	})
}

// containerIDRe matches Docker container IDs (12-64 hex chars) and container
// names (alphanumeric with hyphens, underscores, and dots per Docker naming rules).
var containerIDRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,253}$`)

// isValidContainerID checks that a container ID or name matches the expected
// Docker format to prevent command injection via crafted container identifiers.
func isValidContainerID(id string) bool {
	return id != "" && containerIDRe.MatchString(id)
}
