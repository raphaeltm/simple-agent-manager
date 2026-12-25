package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"time"

	"github.com/workspace/vm-agent/internal/persistence"
	"github.com/workspace/vm-agent/internal/secretexec"
)

func (s *Server) runSecretExec(ctx context.Context, state *secretExecState, argv []string, values map[string]string, secrets []string) {
	defer close(state.Done)
	if state.ReleaseActivity != nil {
		defer state.ReleaseActivity()
	}
	metadata := state.Snapshot.Execution
	target := sessionExecTarget{metadata.ContainerID, metadata.User, metadata.Cwd}
	result := s.execInSession(ctx, state.WorkspaceID, target, secretexec.Input{Argv: argv, Env: values, Secrets: secrets, OutputLimit: secretExecLimit("SECRET_EXEC_OUTPUT_BYTES", defaultSecretExecOutputBytes)})
	status := "completed"
	if result.ExitCode != 0 {
		status = "failed"
	}
	if ctx.Err() == context.Canceled {
		status = "cancelled"
	}
	if result.TimedOut {
		status = "timed_out"
	}
	state.Cancel()
	patternRedacted := redactSessionOutput(&result)
	s.secretExecMu.Lock()
	defer s.secretExecMu.Unlock()
	state.Snapshot.Result = result
	state.Snapshot.PatternRedacted = patternRedacted
	state.Snapshot.Status = status
	state.Snapshot.Execution.CompletedAt = time.Now().UTC().Format(time.RFC3339Nano)
	if err := s.persistSecretExecResultLocked(state); err != nil {
		slog.Error("secret exec: result not persisted, will retry on the next call",
			"workspaceId", state.WorkspaceID, "jobId", state.Snapshot.JobID, "error", err)
		state.PersistencePending = true
	}
}

// persistSecretExecResultLocked stores a finished job. The output was already
// redacted by runSecretExec, so the store must not rewrite it.
func (s *Server) persistSecretExecResultLocked(state *secretExecState) error {
	raw, err := json.Marshal(state.Snapshot)
	if err != nil {
		return err
	}
	// Preserve fingerprint in CurrentStep for durable retry conflict detection.
	if err := s.store.CompleteJobRedacted(state.Snapshot.JobID, state.Snapshot.Status, state.Fingerprint, string(raw)); err != nil {
		return err
	}
	delete(s.secretExecJobs, state.Snapshot.JobID)
	return nil
}

// flushPendingSecretExecsLocked retries results the store refused earlier. The
// caller of a finished job may never ask for it again, and until it is stored it
// counts as running.
func (s *Server) flushPendingSecretExecsLocked() {
	for _, state := range s.secretExecJobs {
		if !state.PersistencePending {
			continue
		}
		if err := s.persistSecretExecResultLocked(state); err != nil {
			slog.Error("secret exec: result still not persisted",
				"workspaceId", state.WorkspaceID, "jobId", state.Snapshot.JobID, "error", err)
		}
	}
}

func (s *Server) handleMcpSecretExecStatus(w http.ResponseWriter, r *http.Request) {
	s.secretExecStatus(w, r, false)
}
func (s *Server) handleMcpSecretExecCancel(w http.ResponseWriter, r *http.Request) {
	s.secretExecStatus(w, r, true)
}
func (s *Server) secretExecStatus(w http.ResponseWriter, r *http.Request, cancel bool) {
	received := time.Now()
	workspace := r.PathValue("workspaceId")
	if !s.requireNodeManagementAuth(w, r, workspace) {
		return
	}
	id := r.PathValue("jobId")
	session := r.URL.Query().Get("agentSessionId")
	if !secretExecJobID.MatchString(id) || session == "" || s.store == nil {
		writeSecretExecError(w, 400, secretExecCodeInvalidRequest, "Invalid job identity")
		return
	}
	if !cancel {
		waitForSecretExec(r, received, s.secretExecDone(id, workspace, session))
	}
	s.writeSecretExecJob(w, id, secretExecScope(workspace, session), cancel)
}

// writeSecretExecJob answers with the caller's own job. It reads the row and the
// running state under one lock, so a job that ends meanwhile is never reported
// as still running.
func (s *Server) writeSecretExecJob(w http.ResponseWriter, id, scope string, cancel bool) {
	s.secretExecMu.Lock()
	defer s.secretExecMu.Unlock()
	job, err := s.store.GetJob(id)
	if err != nil {
		writeSecretExecError(w, 503, secretExecCodeStorage, "Job persistence unavailable")
		return
	}
	if job == nil || job.Kind != secretExecKind || job.ScopeID != scope {
		writeSecretExecError(w, 404, secretExecCodeNotFound, "Job not found")
		return
	}
	state := s.secretExecJobs[id]
	if state == nil {
		s.writeSecretExecSnapshot(w, job, id)
		return
	}
	if state.PersistencePending {
		if err := s.persistSecretExecResultLocked(state); err != nil {
			writeSecretExecError(w, 503, secretExecCodeStorage, "Job persistence unavailable")
			return
		}
	}
	if cancel {
		state.Cancel()
	}
	writeJSON(w, 200, state.Snapshot)
}

func (s *Server) writeSecretExecSnapshot(w http.ResponseWriter, job *persistence.JobRecord, id string) {
	var snapshot secretExecSnapshot
	if err := json.Unmarshal([]byte(job.ResultJSON), &snapshot); err != nil {
		writeSecretExecError(w, 503, secretExecCodeStorage, "Job result unavailable")
		return
	}
	snapshot.JobID = id
	snapshot.Status = job.Status
	writeJSON(w, 200, snapshot)
}

// Shutdown owns cancellation before the persistence store is closed.
func (s *Server) stopSecretExecutions(ctx context.Context) {
	s.stopApprovedCommands(ctx)
	s.secretExecMu.Lock()
	jobs := make([]<-chan struct{}, 0, len(s.secretExecJobs))
	for _, state := range s.secretExecJobs {
		state.Cancel()
		jobs = append(jobs, state.Done)
	}
	s.secretExecMu.Unlock()
	awaitSessionJobs(ctx, jobs)
}

func (s *Server) resolveSecretExecContext(ctx context.Context, workspaceID, sessionID string) (string, string, string, error) {
	if s.secretExecContextResolver != nil {
		return s.secretExecContextResolver(ctx, workspaceID, sessionID)
	}
	s.sessionHostMu.Lock()
	host := s.sessionHosts[workspaceID+":"+sessionID]
	s.sessionHostMu.Unlock()
	if host == nil {
		return "", "", "", secretExecContextError{secretExecCodeSessionInactive, "Agent session is not active; execution does not wake it"}
	}
	launched, user, cwd, active := host.SecretExecutionContext()
	if !active {
		return "", "", "", secretExecContextError{secretExecCodeSessionInactive, "Agent process is not active"}
	}
	if err := s.requireSessionContainer(ctx, workspaceID, launched); err != nil {
		return "", "", "", err
	}
	return launched, user, cwd, nil
}

// requireSessionContainer refuses a job when the workspace no longer runs the
// container the agent was started in.
func (s *Server) requireSessionContainer(ctx context.Context, workspaceID, launched string) error {
	current, _, _, err := s.resolveContainerForWorkspaceContext(ctx, workspaceID)
	if err != nil {
		slog.Warn("secret exec: session container lookup failed", "workspaceId", workspaceID, "error", err)
		return secretExecContextError{secretExecCodeContainerUnavailable, "Session container could not be found"}
	}
	if launched != current {
		return secretExecContextError{secretExecCodeContainerChanged, "Session container changed"}
	}
	return nil
}

func (s *Server) cancelSecretExecutionsForOwner(workspace, session string) {
	s.cancelApprovedCommandsForOwner(workspace, session)
	s.secretExecMu.Lock()
	defer s.secretExecMu.Unlock()
	for _, job := range s.secretExecJobs {
		if job.WorkspaceID == workspace && (session == "" || job.SessionID == session) {
			job.Cancel()
		}
	}
}
