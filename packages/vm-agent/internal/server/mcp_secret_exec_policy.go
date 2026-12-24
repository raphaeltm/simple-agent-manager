package server

import (
	"errors"
	"net/http"
	"strconv"
	"time"
)

// Codes the control plane turns into its own text for the agent. It never
// repeats the message, so a cause without a code reaches nobody. Keep in step
// with SECRET_EXEC_FAILURES in apps/api/src/routes/mcp/secret-exec-failures.ts.
const (
	secretExecCodeInvalidRequest       = "invalid_request"
	secretExecCodeSecretUnavailable    = "secret_unavailable"
	secretExecCodeSessionInactive      = "session_inactive"
	secretExecCodeContainerChanged     = "container_changed"
	secretExecCodeContainerUnavailable = "container_unavailable"
	secretExecCodeWorkspaceBusy        = "workspace_busy"
	secretExecCodeNodeBusy             = "node_busy"
	secretExecCodeKeyConflict          = "key_conflict"
	secretExecCodeNotFound             = "job_not_found"
	secretExecCodeStorage              = "storage_unavailable"
)

func writeSecretExecError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]string{"error": message, "code": code})
}

// secretExecContextError says why a session's container cannot take a job.
type secretExecContextError struct{ code, message string }

func (e secretExecContextError) Error() string { return e.message }

func secretExecContextCode(err error) string {
	var contextErr secretExecContextError
	if errors.As(err, &contextErr) {
		return contextErr.code
	}
	return secretExecCodeSessionInactive
}

// secretExecCapacityLocked returns the limit a new job would exceed, or "". The
// caller holds secretExecMu until the job is registered, so two starts cannot
// both take the last place.
func (s *Server) secretExecCapacityLocked(workspaceID string) (code, message string) {
	if len(s.secretExecJobs) >= secretExecLimit("SECRET_EXEC_MAX_ACTIVE", defaultSecretExecMaxActive) {
		return secretExecCodeNodeBusy, "Execution capacity reached"
	}
	active := 0
	for _, job := range s.secretExecJobs {
		if job.WorkspaceID == workspaceID {
			active++
		}
	}
	if active >= secretExecLimit("SECRET_EXEC_MAX_ACTIVE_PER_WORKSPACE", defaultSecretExecMaxActivePerWorkspace) {
		return secretExecCodeWorkspaceBusy, "Workspace execution capacity reached"
	}
	return "", ""
}

// secretExecDone returns the channel that closes when the session's own running
// job ends, or nil when there is nothing to wait for.
func (s *Server) secretExecDone(id, workspaceID, sessionID string) <-chan struct{} {
	s.secretExecMu.Lock()
	defer s.secretExecMu.Unlock()
	if state := s.secretExecJobs[id]; state != nil && state.WorkspaceID == workspaceID && state.SessionID == sessionID {
		return state.Done
	}
	return nil
}

// waitForSecretExec holds the request until ?waitMs= after it was received and
// reports whether the job ended. Counting from receipt keeps slow preparation
// from pushing the answer past the caller's own timeout. The option travels in the query string because agents without
// it ignore unknown parameters but reject unknown body fields. It must be
// called without secretExecMu: the job needs that lock to finish.
func waitForSecretExec(r *http.Request, received time.Time, done <-chan struct{}) bool {
	if done == nil {
		return false
	}
	requested, err := strconv.Atoi(r.URL.Query().Get("waitMs"))
	if err != nil || requested <= 0 {
		return false
	}
	wait := time.Duration(min(requested, secretExecLimit("SECRET_EXEC_MAX_WAIT_MS", defaultSecretExecMaxWaitMs))) * time.Millisecond
	timer := time.NewTimer(wait - time.Since(received))
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
	case <-r.Context().Done():
	}
	return false
}
