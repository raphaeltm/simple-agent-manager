package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/persistence"
)

const approvedPersistenceError = "Job persistence unavailable"

func (s *Server) handleApprovedCommandStart(w http.ResponseWriter, r *http.Request) {
	workspace := r.PathValue("workspaceId")
	if !s.requireNodeManagementAuth(w, r, workspace) {
		return
	}
	if s.config.IsStandaloneMode() || s.config.IsDeploymentMode() {
		writeError(w, 409, "Approved commands unavailable on this runtime (Instant is unsupported)")
		return
	}
	if s.store == nil {
		writeError(w, 503, approvedPersistenceError)
		return
	}
	job, valid := decodeApprovedJob(w, r)
	if !valid {
		return
	}
	claims, err := s.jwtValidator.ValidateNodeManagementToken(strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")), workspace)
	if err != nil || claims.Subject != job.UserID {
		writeError(w, 403, "Command user does not match management identity")
		return
	}
	fingerprint := approvedCommandFingerprint(job)
	s.approvedCommandsMu.Lock()
	defer s.approvedCommandsMu.Unlock()
	if s.replyToExistingApprovedCommand(w, workspace, job, fingerprint) {
		return
	}
	s.flushApprovedResultsLocked()
	if s.approvedStopping || len(s.approvedCommands) >= secretExecLimit("APPROVED_COMMAND_MAX_ACTIVE", defaultSecretExecMaxActive) {
		denyApprovedStart(w, job)
		return
	}
	s.acceptApprovedCommand(w, r.Context(), workspace, job, fingerprint)
}

// Only after checking for an existing run, and before starting a process,
// can the caller safely release this reservation. A generic HTTP error
// cannot establish that the specific request was never accepted.
func denyApprovedStart(w http.ResponseWriter, job approvedCommandJob) {
	writeJSON(w, http.StatusOK, approvedCommandResult{RunID: job.RunID, Status: "failed", Reason: "denied"})
}

// Caller holds approvedCommandsMu.
func (s *Server) acceptApprovedCommand(w http.ResponseWriter, ctx context.Context, workspace string, job approvedCommandJob, fingerprint string) {
	// The actual live SessionHost determines container, identity and project cwd;
	// no context resolver wakes/recreates a session to accept this job.
	containerID, user, cwd, err := s.resolveSecretExecContext(ctx, workspace, job.SessionID)
	if err != nil {
		denyApprovedStart(w, job)
		return
	}
	if !filepath.IsAbs(cwd) || strings.ContainsRune(cwd, 0) || (containerID == "" && s.secretExecContextResolver == nil) {
		denyApprovedStart(w, job)
		return
	}
	s.workspaceMu.RLock()
	runtime := s.workspaces[workspace]
	validProject := runtime != nil && runtime.ProjectID == job.ProjectID && (runtime.Status == "running" || runtime.Status == "recovery")
	s.workspaceMu.RUnlock()
	if !validProject {
		denyApprovedStart(w, job)
		return
	}
	token := s.approvedCommandToken(workspace)
	generation, ok := decodeCallbackTokenClaims(token)
	if !ok || generation.CallbackGeneration == "" || generation.Workspace != workspace || generation.Scope != "workspace" {
		denyApprovedStart(w, job)
		return
	}
	s.startApprovedAttempt(w, workspace, job, approvedCommandContext{containerID, user, cwd}, generation.CallbackGeneration, fingerprint)
}

func decodeApprovedJob(w http.ResponseWriter, r *http.Request) (approvedCommandJob, bool) {
	var job approvedCommandJob
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, int64(secretExecLimit("APPROVED_COMMAND_BODY_BYTES", defaultSecretExecBodyBytes))))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&job); err != nil {
		writeError(w, 400, "Invalid approved command job")
		return job, false
	}
	var extra any
	if dec.Decode(&extra) != io.EOF {
		writeError(w, 400, "Expected one command object")
		return job, false
	}
	if err := validateApprovedCommandJob(job); err != nil {
		writeError(w, 400, err.Error())
		return job, false
	}
	return job, true
}

// Caller holds approvedCommandsMu across lookup and admission. Only a new
// request can proceed to acquire a lease or start a process.
func (s *Server) replyToExistingApprovedCommand(w http.ResponseWriter, workspace string, job approvedCommandJob, fingerprint string) bool {
	existing, err := s.store.GetJob(job.RunID)
	if err != nil {
		writeError(w, 503, approvedPersistenceError)
		return true
	}
	if existing != nil {
		if existing.Kind != approvedCommandKind || existing.ScopeID != secretExecScope(workspace, job.SessionID) {
			writeError(w, 409, "Run ID belongs to another request")
			return true
		}
		snapshot, err := approvedSnapshot(existing)
		if err != nil {
			writeError(w, 503, "Job result unavailable")
			return true
		}
		if snapshot.Fingerprint != fingerprint {
			writeError(w, 409, "Run ID belongs to another request")
			return true
		}
		if state := s.approvedCommands[job.RunID]; state != nil {
			writeJSON(w, 200, state.Snapshot.Result)
		} else {
			writeJSON(w, 200, snapshot.Result)
		}
		return true
	}
	return false
}

// Caller holds approvedCommandsMu.
func (s *Server) startApprovedAttempt(w http.ResponseWriter, workspace string, job approvedCommandJob, target approvedCommandContext, generation, fingerprint string) {
	// This bounded attempt owns its lifetime after acceptance, independently of
	// the HTTP/chat connection. The host lease and teardown own cancellation.
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(job.Command.TimeoutMs)*time.Millisecond)
	deadline, _ := ctx.Deadline()
	release := func() { /* test context resolver has no SessionHost lease */ }
	s.sessionHostMu.Lock()
	owner := s.sessionHosts[workspace+":"+job.SessionID]
	if !s.approvedCommandTaskMatchesLocked(workspace, job) {
		s.sessionHostMu.Unlock()
		cancel()
		denyApprovedStart(w, job)
		return
	}
	if owner != nil && owner.TrackSecretExecution(job.RunID, deadline, cancel) {
		release = func() { owner.EndSecretExecution(job.RunID) }
	} else if s.secretExecContextResolver == nil {
		s.sessionHostMu.Unlock()
		cancel()
		denyApprovedStart(w, job)
		return
	}
	s.sessionHostMu.Unlock()
	snapshot := approvedCommandSnapshot{WorkspaceID: workspace, SessionID: job.SessionID, Generation: generation, Fingerprint: fingerprint, Result: approvedCommandResult{RunID: job.RunID, Status: "running", Reason: "running"}}
	raw, _ := json.Marshal(snapshot)
	if err := s.store.UpsertJob(persistence.JobRecord{ID: job.RunID, Kind: approvedCommandKind, ScopeID: secretExecScope(workspace, job.SessionID), Status: "running", CurrentStep: fingerprint, ResultJSON: string(raw)}); err != nil {
		cancel()
		release()
		denyApprovedStart(w, job)
		return
	}
	state := &approvedCommandState{Snapshot: snapshot, Cancel: cancel, Done: make(chan struct{}), ReleaseActivity: release}
	if s.approvedCommands == nil {
		s.approvedCommands = map[string]*approvedCommandState{}
	}
	s.approvedCommands[job.RunID] = state
	go s.runApprovedCommand(ctx, state, job, target)
	writeJSON(w, http.StatusAccepted, snapshot.Result)
}

// Caller holds sessionHostMu. A live container alone cannot identify the task.
func (s *Server) approvedCommandTaskMatchesLocked(workspace string, job approvedCommandJob) bool {
	task, ok := s.sessionHostTaskContext(workspace+":"+job.SessionID, workspace)
	return ok && task.TaskID == job.TaskID && task.ProjectID == job.ProjectID && task.WorkspaceID == workspace
}

func (s *Server) handleApprovedCommandStatus(w http.ResponseWriter, r *http.Request) {
	s.approvedCommandStatus(w, r, false)
}
func (s *Server) handleApprovedCommandCancel(w http.ResponseWriter, r *http.Request) {
	s.approvedCommandStatus(w, r, true)
}
func (s *Server) approvedCommandStatus(w http.ResponseWriter, r *http.Request, cancel bool) {
	workspace, session, id := r.PathValue("workspaceId"), r.URL.Query().Get("agentSessionId"), r.PathValue("runId")
	if !s.requireNodeManagementAuth(w, r, workspace) {
		return
	}
	if !approvedRunID.MatchString(id) || session == "" {
		writeError(w, 400, "Invalid run identity")
		return
	}
	if s.store == nil {
		writeError(w, 503, approvedPersistenceError)
		return
	}
	s.approvedCommandsMu.Lock()
	defer s.approvedCommandsMu.Unlock()
	s.flushApprovedResultsLocked()
	job, err := s.store.GetJob(id)
	if err != nil {
		writeError(w, 503, approvedPersistenceError)
		return
	}
	if job == nil || job.Kind != approvedCommandKind || job.ScopeID != secretExecScope(workspace, session) {
		writeError(w, 404, "Run not found")
		return
	}
	if state := s.approvedCommands[id]; state != nil {
		if cancel {
			state.Cancel()
		}
		writeJSON(w, 200, state.Snapshot.Result)
		return
	}
	snapshot, err := approvedSnapshot(job)
	if err != nil {
		writeError(w, 503, "Job result unavailable")
		return
	}
	writeJSON(w, 200, snapshot.Result)
}

// A failed final write retains its slot. Retry on admission and status reads
// under approvedCommandsMu, only after the worker has finished its callbacks.
func (s *Server) flushApprovedResultsLocked() {
	for id, state := range s.approvedCommands {
		select {
		case <-state.Done:
			if s.persistApprovedCommand(state.Snapshot) {
				delete(s.approvedCommands, id)
			}
		default:
		}
	}
}

func approvedSnapshot(job *persistence.JobRecord) (approvedCommandSnapshot, error) {
	var snapshot approvedCommandSnapshot
	err := json.Unmarshal([]byte(job.ResultJSON), &snapshot)
	// The durable startup sweep marks jobs interrupted without rewriting JSON.
	// It must never resurrect their old running result or earn a pass.
	if job.Status == "interrupted" {
		snapshot.Result = approvedCommandResult{RunID: job.ID, Status: "interrupted", Reason: "interrupted"}
	}
	return snapshot, err
}
func (s *Server) cancelApprovedCommandsForOwner(workspace, session string) {
	s.approvedCommandsMu.Lock()
	defer s.approvedCommandsMu.Unlock()
	for _, state := range s.approvedCommands {
		if state.Snapshot.WorkspaceID == workspace && (session == "" || state.Snapshot.SessionID == session) {
			state.Cancel()
		}
	}
}
func (s *Server) stopApprovedCommands(ctx context.Context) {
	if s.approvedRecoveryCancel != nil {
		s.approvedRecoveryCancel()
	}
	if s.approvedRecoveryDone != nil {
		select {
		case <-s.approvedRecoveryDone:
		case <-ctx.Done():
			return
		}
	}
	s.approvedCommandsMu.Lock()
	s.approvedStopping = true
	jobs := make([]*approvedCommandState, 0, len(s.approvedCommands))
	for _, state := range s.approvedCommands {
		state.Cancel()
		jobs = append(jobs, state)
	}
	s.approvedCommandsMu.Unlock()
	for _, state := range jobs {
		select {
		case <-state.Done:
		case <-ctx.Done():
			return
		}
	}
}
