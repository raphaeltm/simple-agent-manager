package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/persistence"
	"github.com/workspace/vm-agent/internal/secretexec"
)

const (
	defaultSecretExecTimeoutMs    = 600000
	defaultSecretExecMaxTimeoutMs = 3600000
	defaultSecretExecOutputBytes  = 65536
	// Jobs that may run at once on this VM agent, and how many of those one
	// workspace may hold, so co-hosted workspaces always have room.
	defaultSecretExecMaxActive             = 8
	defaultSecretExecMaxActivePerWorkspace = 6
	// Longest a start or status call waits for a job to end. It must stay well
	// below the control plane's request timeout (15 s by default).
	defaultSecretExecMaxWaitMs        = 8000
	defaultSecretExecBodyBytes        = 1048576
	defaultSecretExecGraceMs          = 1000
	defaultSecretExecTransportGraceMs = 2000
	secretExecKind                    = "secret-exec"
)

var secretExecEnvKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
var secretExecJobID = regexp.MustCompile(`^sx-[a-f0-9]{64}$`)

type secretExecRequest struct {
	JobID       string            `json:"jobId"`
	SessionID   string            `json:"agentSessionId"`
	UserID      string            `json:"userId"`
	ProjectID   string            `json:"projectId"`
	TaskID      string            `json:"taskId"`
	Fingerprint string            `json:"fingerprint"`
	Argv        []string          `json:"argv"`
	Command     *string           `json:"command"`
	Shell       string            `json:"shell"`
	Cwd         string            `json:"cwd"`
	Env         map[string]string `json:"env"`
	SecretNames []string          `json:"secretNames"`
	ManagedEnv  []secretExecEnv   `json:"managedEnv"`
	TimeoutMs   int               `json:"timeoutMs"`
}
type secretExecEnv struct {
	Key      string `json:"key"`
	Value    string `json:"value"`
	IsSecret bool   `json:"isSecret"`
}
type secretExecMetadata struct {
	ContainerID        string   `json:"containerId"`
	User               string   `json:"user"`
	Cwd                string   `json:"cwd"`
	EnvironmentMode    string   `json:"environmentMode"`
	SecretNames        []string `json:"secretNames,omitempty"`
	ActorUserID        string   `json:"actorUserId,omitempty"`
	WorkspaceID        string   `json:"workspaceId"`
	AgentSessionID     string   `json:"agentSessionId"`
	ProjectID          string   `json:"projectId,omitempty"`
	TaskID             string   `json:"taskId,omitempty"`
	CommandMode        string   `json:"commandMode"`
	CommandFingerprint string   `json:"commandFingerprint"`
	StartedAt          string   `json:"startedAt"`
	CompletedAt        string   `json:"completedAt,omitempty"`
}
type secretExecSnapshot struct {
	JobID  string `json:"jobId"`
	Status string `json:"status"`
	secretexec.Result
	// PatternRedacted: text that looks like a credential was masked, as opposed
	// to Redacted, which means a value given to this command was.
	PatternRedacted bool               `json:"patternRedacted"`
	Execution       secretExecMetadata `json:"execution"`
}
type secretExecState struct {
	Snapshot           secretExecSnapshot
	Fingerprint        string
	SessionID          string
	WorkspaceID        string
	Cancel             context.CancelFunc
	Done               chan struct{}
	PersistencePending bool
	ReleaseActivity    func()
}

func secretExecLimit(name string, fallback int) int {
	if n, e := strconv.Atoi(os.Getenv(name)); e == nil && n > 0 {
		return n
	}
	return fallback
}
func secretExecScope(workspace, session string) string {
	sum := sha256.Sum256([]byte(workspace + "\x00" + session))
	return hex.EncodeToString(sum[:])
}

func (s *Server) handleMcpSecretExecStart(w http.ResponseWriter, r *http.Request) {
	received := time.Now()
	workspaceID := r.PathValue("workspaceId")
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	// Audit caller identity comes from the verified management token, not the body.
	claims, claimErr := s.jwtValidator.ValidateNodeManagementToken(strings.TrimSpace(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")), workspaceID)
	if claimErr != nil {
		writeError(w, 401, "Invalid management identity")
		return
	}
	if s.store == nil {
		writeSecretExecError(w, 503, secretExecCodeStorage, "Job persistence unavailable")
		return
	}
	var req secretExecRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, int64(secretExecLimit("SECRET_EXEC_BODY_BYTES", defaultSecretExecBodyBytes))))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeSecretExecError(w, 400, secretExecCodeInvalidRequest, "Invalid execution request")
		return
	}
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		writeSecretExecError(w, 400, secretExecCodeInvalidRequest, "Execution request must contain one JSON object")
		return
	}
	if err := validateSecretExecRequest(&req); err != nil {
		writeSecretExecError(w, 400, secretExecCodeInvalidRequest, err.Error())
		return
	}
	containerID, user, cwd, err := s.resolveSecretExecContext(r.Context(), workspaceID, req.SessionID)
	if err != nil {
		writeSecretExecError(w, 409, secretExecContextCode(err), err.Error())
		return
	}
	if req.Cwd != "" {
		cwd = req.Cwd
	}
	if !filepath.IsAbs(cwd) || strings.ContainsRune(cwd, 0) {
		writeSecretExecError(w, 400, secretExecCodeInvalidRequest, "cwd must be absolute")
		return
	}
	values := make(map[string]string)
	mode := "placeholder"
	if containerID != "" {
		for _, entry := range acp.ReadContainerEnvFiles(r.Context(), containerID) {
			key, value, ok := strings.Cut(entry, "=")
			if ok {
				values[key] = value
			}
		}
		if len(values) == 0 {
			// Every container has these files. With none readable, nothing shows
			// that it holds placeholders.
			mode = "legacy"
		}
	}
	selected := make(map[string]bool)
	for _, name := range req.SecretNames {
		selected[name] = true
	}
	secrets := []string{}
	for _, item := range req.ManagedEnv {
		if !secretExecEnvKey.MatchString(item.Key) || strings.ContainsRune(item.Value, 0) {
			writeSecretExecError(w, 400, secretExecCodeInvalidRequest, "Invalid managed environment")
			return
		}
		if item.IsSecret {
			placeholder := "__SAM_SECRET_REQUIRES_EXEC_WITH_SECRETS__" + item.Key + "__"
			// Legacy means the container still holds a real value. A name it does not
			// hold at all (minted for this job, or stored after the container
			// started) exposes nothing.
			if current, present := values[item.Key]; present && current != placeholder {
				mode = "legacy"
			}
			if selected[item.Key] {
				secrets = append(secrets, item.Value)
				delete(selected, item.Key)
			} else if item.Value != placeholder {
				writeSecretExecError(w, 400, secretExecCodeInvalidRequest, "Unselected secret must be a placeholder")
				return
			}
		}
		values[item.Key] = item.Value
	}
	if len(selected) > 0 {
		writeSecretExecError(w, 400, secretExecCodeSecretUnavailable, "Selected secret unavailable")
		return
	}
	for key, value := range req.Env {
		for _, item := range req.ManagedEnv {
			if item.Key == key && item.IsSecret {
				writeSecretExecError(w, 400, secretExecCodeInvalidRequest, "Secret environment cannot be overridden")
				return
			}
		}
		values[key] = value
	}
	argv := req.Argv
	if req.Command != nil {
		if req.Shell == "bash" {
			argv = []string{"bash", "--noprofile", "--norc", "-c", *req.Command}
		} else {
			argv = []string{"sh", "-c", *req.Command}
		}
	}
	scope := secretExecScope(workspaceID, req.SessionID)
	s.secretExecMu.Lock()
	if s.secretExecJobs == nil {
		s.secretExecJobs = make(map[string]*secretExecState)
	}
	existing, err := s.store.GetJob(req.JobID)
	if err != nil {
		s.secretExecMu.Unlock()
		writeSecretExecError(w, 503, secretExecCodeStorage, "Job persistence unavailable")
		return
	}
	if existing != nil {
		s.secretExecMu.Unlock()
		if existing.Kind != secretExecKind || existing.ScopeID != scope || existing.CurrentStep != req.Fingerprint {
			writeSecretExecError(w, 409, secretExecCodeKeyConflict, "Job key belongs to a different request")
			return
		}
		waitForSecretExec(r, received, s.secretExecDone(req.JobID, workspaceID, req.SessionID))
		s.writeSecretExecJob(w, req.JobID, scope, false)
		return
	}
	s.flushPendingSecretExecsLocked()
	if code, message := s.secretExecCapacityLocked(workspaceID); code != "" {
		s.secretExecMu.Unlock()
		writeSecretExecError(w, 429, code, message)
		return
	}
	commandMode := "argv"
	if req.Command != nil {
		commandMode = req.Shell
	}
	snapshot := secretExecSnapshot{JobID: req.JobID, Status: "running", Result: secretexec.Result{ExitCode: -1}, Execution: secretExecMetadata{ContainerID: containerID, User: user, Cwd: cwd, EnvironmentMode: mode, SecretNames: append([]string(nil), req.SecretNames...), ActorUserID: claims.Subject, WorkspaceID: workspaceID, AgentSessionID: req.SessionID, ProjectID: req.ProjectID, TaskID: req.TaskID, CommandMode: commandMode, CommandFingerprint: req.Fingerprint, StartedAt: time.Now().UTC().Format(time.RFC3339Nano)}}
	// Register job-owned activity while fenced by the job mutex; explicit stop
	// removes/stops the host and then cancels any inserted job.
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(req.TimeoutMs)*time.Millisecond)
	deadline, _ := ctx.Deadline()
	releaseActivity := func() {}
	s.sessionHostMu.Lock()
	owner := s.sessionHosts[workspaceID+":"+req.SessionID]
	if owner != nil && owner.TrackSecretExecution(req.JobID, deadline, cancel) {
		releaseActivity = func() { owner.EndSecretExecution(req.JobID) }
	} else if s.secretExecContextResolver == nil {
		s.sessionHostMu.Unlock()
		cancel()
		s.secretExecMu.Unlock()
		writeSecretExecError(w, 409, secretExecCodeSessionInactive, "Agent session stopped before job acceptance")
		return
	}
	s.sessionHostMu.Unlock()
	raw, _ := json.Marshal(snapshot)
	if err := s.store.UpsertJob(persistence.JobRecord{ID: req.JobID, Kind: secretExecKind, ScopeID: scope, Status: "running", CurrentStep: req.Fingerprint, ResultJSON: string(raw)}); err != nil {
		cancel()
		releaseActivity()
		s.secretExecMu.Unlock()
		writeSecretExecError(w, 503, secretExecCodeStorage, "Job persistence unavailable")
		return
	}
	// This bounded job owns its lifetime after acceptance; never use r.Context().
	state := &secretExecState{Snapshot: snapshot, Fingerprint: req.Fingerprint, SessionID: req.SessionID, WorkspaceID: workspaceID, Cancel: cancel, Done: make(chan struct{}), ReleaseActivity: releaseActivity}
	s.secretExecJobs[req.JobID] = state
	s.secretExecMu.Unlock()
	go s.runSecretExec(ctx, state, argv, values, secrets)
	if waitForSecretExec(r, received, state.Done) {
		// The same read as a status call: a result that was not saved is refused.
		s.writeSecretExecJob(w, req.JobID, scope, false)
		return
	}
	writeJSON(w, http.StatusAccepted, snapshot)
}

func unsupportedSecretExecEnvName(name string) bool {
	switch name {
	case "ENV", "BASH_ENV", "UID", "EUID", "PPID", "SHELLOPTS", "BASHOPTS", "BASH_VERSINFO":
		return true
	}
	return false
}

func validateSecretExecRequest(req *secretExecRequest) error {
	for _, item := range req.ManagedEnv {
		if unsupportedSecretExecEnvName(item.Key) {
			return fmt.Errorf("Unsupported managed shell environment variable name")
		}
	}
	if !secretExecJobID.MatchString(req.JobID) || req.SessionID == "" || len(req.Fingerprint) != 64 {
		return fmt.Errorf("Invalid job identity")
	}
	if (len(req.Argv) > 0) == (req.Command != nil) {
		return fmt.Errorf("Choose exactly argv or command with shell")
	}
	if req.Command != nil && req.Shell != "bash" && req.Shell != "sh" {
		return fmt.Errorf("Explicit bash or sh is required")
	}
	if req.Command == nil && req.Shell != "" {
		return fmt.Errorf("shell requires command")
	}
	for _, arg := range req.Argv {
		if strings.ContainsRune(arg, 0) {
			return fmt.Errorf("Arguments cannot contain NUL")
		}
	}
	if req.Command != nil && strings.ContainsRune(*req.Command, 0) {
		return fmt.Errorf("Command cannot contain NUL")
	}
	for key, value := range req.Env {
		if unsupportedSecretExecEnvName(key) {
			return fmt.Errorf("Unsupported shell environment variable name")
		}
		if !secretExecEnvKey.MatchString(key) || strings.ContainsRune(value, 0) {
			return fmt.Errorf("Invalid environment override")
		}
	}
	for _, name := range req.SecretNames {
		if unsupportedSecretExecEnvName(name) {
			return fmt.Errorf("Unsupported shell environment variable name")
		}
	}
	if req.TimeoutMs == 0 {
		req.TimeoutMs = secretExecLimit("SECRET_EXEC_TIMEOUT_MS", defaultSecretExecTimeoutMs)
	}
	if req.TimeoutMs < 1 || req.TimeoutMs > secretExecLimit("SECRET_EXEC_MAX_TIMEOUT_MS", defaultSecretExecMaxTimeoutMs) {
		return fmt.Errorf("Timeout exceeds configured bounds")
	}
	return nil
}
