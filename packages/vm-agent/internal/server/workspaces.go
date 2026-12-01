package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

const (
	vmExecutionProtocolVersion        = 1
	acpInteractionCapabilityVersion   = 1
	maxDeliveryIDLength               = 128
	maxRolloverOperationIDLength      = 128
	maxAcpInteractionIDLength         = 128
	maxAcpInteractionGenerationLength = 128
)

type sendPromptRequest struct {
	ProtocolVersion int    `json:"protocolVersion,omitempty"`
	DeliveryID      string `json:"deliveryId,omitempty"`
	Prompt          string `json:"prompt"`
	MessageID       string `json:"messageId"`
}

func validExecutionProtocolID(value string, maxLength int) bool {
	if value == "" || len(value) > maxLength {
		return false
	}
	for _, char := range value {
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || char == '-' || char == '_' || char == '.' || char == ':' {
			continue
		}
		return false
	}
	return true
}

func (s *Server) stopSessionHost(workspaceID, sessionID string) {
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	existing := s.sessionHosts[hostKey]
	if existing != nil {
		existing.Stop()
		delete(s.sessionHosts, hostKey)
	}
	delete(s.sessionMcpServers, hostKey)
	delete(s.sessionProfileOvr, hostKey)
	delete(s.sessionTaskCtx, hostKey)
	delete(s.sessionManualInteractionConfig, hostKey)
	s.sessionHostMu.Unlock()
	s.cancelSecretExecutionsForOwner(workspaceID, sessionID)

	// Clean up persisted MCP servers (best-effort).
	if s.store != nil {
		if err := s.store.DeleteSessionMcpServers(workspaceID, sessionID); err != nil {
			slog.Warn("Failed to delete MCP servers from SQLite",
				"workspace", workspaceID, "session", sessionID, "error", err)
		}
	}
}

// removeWorkspaceContainer stops and removes the Docker container associated with
// a workspace. This must be called before removing the workspace's Docker volume
// (Docker won't remove a volume that's in use by a container).
func (s *Server) removeWorkspaceContainer(workspaceID string) {
	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		return
	}

	labelValue := strings.TrimSpace(runtime.ContainerLabelValue)
	if labelValue == "" {
		return
	}

	filter := "label=" + s.config.ContainerLabelKey + "=" + labelValue
	ctx := context.Background()

	// Find all containers (running or stopped) matching the label.
	cmd := exec.CommandContext(ctx, "docker", "ps", "-aq", "--filter", filter)
	output, err := cmd.Output()
	if err != nil {
		slog.Warn("Failed to list containers for workspace", "workspace", workspaceID, "error", err)
		return
	}

	containers := strings.Fields(string(output))
	for _, id := range containers {
		slog.Info("Removing container", "containerId", id, "workspace", workspaceID)
		rmCmd := exec.CommandContext(ctx, "docker", "rm", "-f", id)
		if rmOutput, rmErr := rmCmd.CombinedOutput(); rmErr != nil {
			slog.Warn("Failed to remove container", "containerId", id, "error", rmErr, "output", strings.TrimSpace(string(rmOutput)))
		}
	}
}

func (s *Server) stopSessionHostsForWorkspace(workspaceID string) {
	s.stopSessionHostsForWorkspaceWith(workspaceID, (*acp.SessionHost).Stop)
}

// stopSessionHostsForWorkspaceEviction stops a committed eviction's hosts. Their
// in-flight prompts complete as evicted rather than cancelled: the eviction delivery,
// not a prompt callback, reports the interrupted work to the control plane.
func (s *Server) stopSessionHostsForWorkspaceEviction(workspaceID string) {
	s.stopSessionHostsForWorkspaceWith(workspaceID, (*acp.SessionHost).StopForEviction)
}

func (s *Server) stopSessionHostsForWorkspaceWith(workspaceID string, stop func(*acp.SessionHost)) {
	s.cancelSecretExecutionsForOwner(workspaceID, "")
	prefix := workspaceID + ":"

	var hosts []*acp.SessionHost
	s.sessionHostMu.Lock()
	for key, host := range s.sessionHosts {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		hosts = append(hosts, host)
		delete(s.sessionHosts, key)
		delete(s.sessionMcpServers, key)
		delete(s.sessionProfileOvr, key)
		delete(s.sessionTaskCtx, key)
		delete(s.sessionManualInteractionConfig, key)
	}
	s.sessionHostMu.Unlock()
	for _, host := range hosts {
		stop(host)
	}

	// Clean up all persisted MCP servers for this workspace (best-effort).
	if s.store != nil {
		if err := s.store.DeleteWorkspaceMcpServers(workspaceID); err != nil {
			slog.Warn("Failed to delete workspace MCP servers from SQLite",
				"workspace", workspaceID, "error", err)
		}
	}
}

func (s *Server) requireNodeManagementAuth(w http.ResponseWriter, r *http.Request, workspaceID string) bool {
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	if authHeader == "" || !strings.HasPrefix(authHeader, "Bearer ") {
		writeError(w, http.StatusUnauthorized, "missing Authorization header")
		return false
	}
	token := strings.TrimSpace(strings.TrimPrefix(authHeader, "Bearer "))
	if token == "" {
		writeError(w, http.StatusUnauthorized, "missing bearer token")
		return false
	}

	claims, err := s.jwtValidator.ValidateNodeManagementToken(token, workspaceID)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid management token")
		return false
	}

	routedNode := s.routedNodeID(r)
	if routedNode != "" && routedNode != s.config.NodeID {
		writeError(w, http.StatusForbidden, "node route mismatch")
		return false
	}

	if workspaceID != "" {
		routedWorkspace := s.routedWorkspaceID(r)
		if routedWorkspace == "" || routedWorkspace != workspaceID {
			writeError(w, http.StatusForbidden, "workspace route mismatch")
			return false
		}
		if claims.Workspace != workspaceID {
			writeError(w, http.StatusForbidden, "workspace claim mismatch")
			return false
		}
	}

	return true
}

func (s *Server) handleListWorkspaces(w http.ResponseWriter, r *http.Request) {
	if !s.requireNodeManagementAuth(w, r, "") {
		return
	}

	s.workspaceMu.RLock()
	defer s.workspaceMu.RUnlock()

	type workspaceSummary struct {
		ID         string `json:"id"`
		Repository string `json:"repository,omitempty"`
		Branch     string `json:"branch,omitempty"`
		Status     string `json:"status"`
		CreatedAt  string `json:"createdAt"`
		UpdatedAt  string `json:"updatedAt"`
		Sessions   int    `json:"sessions"`
	}

	result := make([]workspaceSummary, 0, len(s.workspaces))
	for _, runtime := range s.workspaces {
		result = append(result, workspaceSummary{
			ID:         runtime.ID,
			Repository: runtime.Repository,
			Branch:     runtime.Branch,
			Status:     runtime.Status,
			CreatedAt:  runtime.CreatedAt.Format(timeRFC3339),
			UpdatedAt:  runtime.UpdatedAt.Format(timeRFC3339),
			Sessions:   runtime.PTY.SessionCount(),
		})
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{"workspaces": result})
}

const (
	timeRFC3339                = "2006-01-02T15:04:05Z07:00"
	workspaceIDRequiredMessage = "workspaceId is required"
)

func workspaceCreateConflict(runtime *WorkspaceRuntime, repository, branch, devcontainerConfigName string, lightweight bool) string {
	if runtime == nil {
		return ""
	}
	if runtime.Repository != "" && repository != "" && runtime.Repository != repository {
		return "workspace already exists with a different repository"
	}
	if runtime.Branch != "" && branch != "" && runtime.Branch != branch {
		return "workspace already exists with a different branch"
	}
	if runtime.DevcontainerConfigName != "" && devcontainerConfigName != "" && runtime.DevcontainerConfigName != devcontainerConfigName {
		return "workspace already exists with a different devcontainer config"
	}
	if runtime.Lightweight != lightweight {
		return "workspace already exists with a different workspace profile"
	}
	return ""
}

func (s *Server) maybeHandleDuplicateWorkspaceCreate(w http.ResponseWriter, workspaceID, repository, branch, devcontainerConfigName string, lightweight bool) bool {
	s.workspaceMu.RLock()
	runtime, ok := s.workspaces[workspaceID]
	if !ok {
		s.workspaceMu.RUnlock()
		return false
	}

	status := runtime.Status
	provisioningActive := runtime.ProvisioningActive
	conflict := workspaceCreateConflict(runtime, repository, branch, devcontainerConfigName, lightweight)
	s.workspaceMu.RUnlock()

	if conflict != "" {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"error":       "workspace_conflict",
			"message":     conflict,
			"workspaceId": workspaceID,
			"status":      status,
		})
		return true
	}

	if provisioningActive || status == "running" || status == "recovery" {
		statusCode := http.StatusOK
		if provisioningActive {
			statusCode = http.StatusAccepted
		}
		slog.Warn("Workspace creation replay accepted idempotently",
			"workspace", workspaceID,
			"status", status,
			"provisioningActive", provisioningActive)
		writeJSON(w, statusCode, map[string]interface{}{
			"workspaceId": workspaceID,
			"status":      status,
		})
		return true
	}

	if status == "creating" {
		return false
	}

	writeJSON(w, http.StatusConflict, map[string]interface{}{
		"error":       "workspace_not_creatable",
		"message":     "Workspace cannot be created from current state: " + status,
		"workspaceId": workspaceID,
		"status":      status,
	})
	return true
}

// resourceDiagnostics holds the result of a post-timeout resource check.
type resourceDiagnostics struct {
	Metrics      *sysinfo.QuickMetrics `json:"metrics"`
	NumCPU       int                   `json:"numCpu"`
	CPUPerCore   float64               `json:"cpuPerCore"`
	CPUSaturated bool                  `json:"cpuSaturated"`
	MemExhausted bool                  `json:"memExhausted"`
	DiskFull     bool                  `json:"diskFull"`
	Message      string                `json:"message"`
}

// buildTimeoutDiagnostics enriches a timeout error with resource usage information.
// If the error is not a deadline exceeded or sysinfo collection fails, it returns
// the original error message unchanged and nil diagnostics.
func (s *Server) buildTimeoutDiagnostics(err error) (string, *resourceDiagnostics) {
	if !errors.Is(err, context.DeadlineExceeded) {
		return err.Error(), nil
	}

	metrics, collectErr := s.sysInfoCollector.CollectQuick()
	if collectErr != nil {
		slog.Warn("Failed to collect resource diagnostics after timeout",
			"error", collectErr,
		)
		return err.Error(), nil
	}

	numCPU := runtime.NumCPU()
	cpuPerCore := 0.0
	if numCPU > 0 {
		cpuPerCore = metrics.CPULoadAvg1 / float64(numCPU)
	}

	diag := &resourceDiagnostics{
		Metrics:      metrics,
		NumCPU:       numCPU,
		CPUPerCore:   cpuPerCore,
		CPUSaturated: cpuPerCore > s.config.DiagCPUSaturationThreshold,
		MemExhausted: metrics.MemoryPercent > s.config.DiagMemExhaustedThreshold,
		DiskFull:     metrics.DiskPercent > s.config.DiagDiskFullThreshold,
	}

	var msg strings.Builder
	fmt.Fprintf(&msg, "Workspace build timed out. Resource diagnostics: CPU load %.1f (%.1fx per core on %d cores), memory %.0f%% used, disk %.0f%% used.",
		metrics.CPULoadAvg1, cpuPerCore, numCPU, metrics.MemoryPercent, metrics.DiskPercent)

	var constraints []string
	if diag.CPUSaturated {
		constraints = append(constraints, "CPU")
	}
	if diag.MemExhausted {
		constraints = append(constraints, "memory")
	}
	if diag.DiskFull {
		constraints = append(constraints, "disk")
	}

	if len(constraints) > 0 {
		fmt.Fprintf(&msg, " The VM appears %s constrained — try using a larger VM size for this project.", strings.Join(constraints, " and "))
	}

	diag.Message = msg.String()
	return diag.Message, diag
}

func (s *Server) startWorkspaceProvision(
	runtime *WorkspaceRuntime,
	provisionRuntime WorkspaceRuntime,
	failureType string,
	failureMessage string,
	successType string,
	successMessage string,
	detail map[string]interface{},
	credentialGenerationRotated bool, // restart/rebuild delivered a new callback generation's token
) {
	go func() {
		if credentialGenerationRotated {
			// Before anything else, so no provisioning step or agent keeps running
			// with the previous generation's revoked credentials. The new callback
			// token already reached every SessionHost during the claim
			// (propagateWorkspaceCallbackToken). First exchange the sessions'
			// sam-mcp tokens (bounded by its own budget) and hand them to the
			// hosts, then restart each host's running agent process in place so
			// the replacement starts with both. The hosts stay registered: the
			// control plane's task-liveness probe fails a task whose agent host
			// is stopped (task_agent_host_stopped).
			s.rotateWorkspaceSamMcpTokens(provisionRuntime.ID, provisionRuntime.CallbackToken)
			s.restartSessionAgentsForWorkspace(provisionRuntime.ID)
		}
		s.acquireBuildSlot(provisionRuntime.ID)
		defer s.releaseBuildSlot(provisionRuntime.ID)
		go s.notifyWorkspaceBuildStarted(provisionRuntime)

		defer func() {
			if runtime == nil {
				return
			}
			s.workspaceMu.Lock()
			runtime.ProvisioningActive = false
			s.workspaceMu.Unlock()
		}()

		recoveryMode, err := s.provisionWorkspaceRuntime(context.Background(), &provisionRuntime)
		s.applyProvisionedContainerUser(provisionRuntime.ID, provisionRuntime.ContainerUser)

		// Mark the boot log broadcaster as complete and schedule cleanup.
		// This notifies connected WebSocket clients that provisioning is done.
		if broadcaster := s.bootLogBroadcasters.Get(provisionRuntime.ID); broadcaster != nil {
			broadcaster.MarkComplete()
		}

		if err != nil {
			// Check if the workspace actually provisioned fine but only the
			// control-plane callback failed (transient network issue).
			var cbErr *bootstrap.CallbackError
			if errors.As(err, &cbErr) {
				// Workspace is functional — transition to the ready state and
				// mark the callback as pending so the heartbeat loop retries it.
				nextStatus := cbErr.Status
				if nextStatus == "" {
					nextStatus = "running"
				}
				s.casWorkspaceStatus(provisionRuntime.ID, []string{"creating"}, nextStatus)
				s.markReadyCallbackPending(provisionRuntime.ID, nextStatus)

				slog.Warn("Workspace ready but callback failed — will retry on next heartbeat",
					"workspace", provisionRuntime.ID,
					"status", nextStatus,
					"callbackError", cbErr.Err,
				)

				successDetail := make(map[string]interface{}, len(detail)+2)
				for key, value := range detail {
					successDetail[key] = value
				}
				successDetail["callbackPending"] = true
				if nextStatus == "recovery" {
					successDetail["recoveryMode"] = true
				}
				s.appendNodeEvent(provisionRuntime.ID, "warn", successType, successMessage+" (callback pending)", successDetail)

				// Start port scanner — workspace is functional
				s.StartPortScanner(provisionRuntime.ID)
				return
			}

			// Real provisioning failure.
			// CAS: only transition to error if still in "creating" state.
			// If the workspace was stopped/deleted while provisioning, skip.
			s.casWorkspaceStatus(provisionRuntime.ID, []string{"creating"}, "error")

			// Enrich timeout errors with resource diagnostics so the user
			// knows whether the VM was under-resourced.
			errorMsg, diag := s.buildTimeoutDiagnostics(err)

			callbackToken := s.callbackTokenForWorkspace(provisionRuntime.ID)
			if callbackToken != "" {
				if callbackErr := s.notifyWorkspaceProvisioningFailed(context.Background(), provisionRuntime.ID, callbackToken, errorMsg); callbackErr != nil {
					slog.Error("Provisioning-failed callback error", "workspace", provisionRuntime.ID, "error", callbackErr)
				}
			}

			failureDetail := make(map[string]interface{}, len(detail)+2)
			for key, value := range detail {
				failureDetail[key] = value
			}
			failureDetail["error"] = errorMsg
			if diag != nil {
				failureDetail["resourceDiagnostics"] = diag
			}

			s.appendNodeEvent(provisionRuntime.ID, "error", failureType, failureMessage, failureDetail)
			return
		}

		nextStatus := "running"
		if recoveryMode {
			nextStatus = "recovery"
		}

		// CAS: only transition to a ready state if still in "creating" state.
		// Prevents overwriting "stopped" if user stopped workspace during provisioning.
		if !s.casWorkspaceStatus(provisionRuntime.ID, []string{"creating"}, nextStatus) {
			slog.Warn("Provisioning completed but status already changed from creating, skipping transition", "workspace", provisionRuntime.ID, "targetStatus", nextStatus)
			return
		}

		successDetail := make(map[string]interface{}, len(detail)+1)
		for key, value := range detail {
			successDetail[key] = value
		}
		if recoveryMode {
			successDetail["devcontainerFallback"] = true
			successDetail["recoveryMode"] = true
		}

		s.appendNodeEvent(provisionRuntime.ID, "info", successType, successMessage, successDetail)

		// Start port scanner for the newly provisioned workspace.
		// This is the dynamic-workspace counterpart to the boot-time scanner
		// started in OnBootstrapComplete (server.go).
		s.StartPortScanner(runtime.ID)
	}()
}

func (s *Server) acquireBuildSlot(workspaceID string) {
	if s.buildQueue == nil {
		return
	}
	slog.Info("Workspace provisioning waiting for build slot", "workspace", workspaceID)
	s.buildQueue <- struct{}{}
	slog.Info("Workspace provisioning acquired build slot", "workspace", workspaceID)
}

func (s *Server) releaseBuildSlot(workspaceID string) {
	if s.buildQueue == nil {
		return
	}
	select {
	case <-s.buildQueue:
		slog.Info("Workspace provisioning released build slot", "workspace", workspaceID)
	default:
	}
}

func (s *Server) notifyWorkspaceBuildStarted(runtime WorkspaceRuntime) {
	projectID := strings.TrimSpace(runtime.ProjectID)
	taskID := strings.TrimSpace(runtime.TaskID)
	callbackToken := strings.TrimSpace(runtime.CallbackToken)
	if projectID == "" || taskID == "" || callbackToken == "" || s.config.ControlPlaneURL == "" {
		return
	}

	ctx := context.Background()
	cancel := func() {}
	if s.config.WorkspaceReadyCallbackTimeout > 0 {
		ctx, cancel = context.WithTimeout(ctx, s.config.WorkspaceReadyCallbackTimeout)
	}
	defer cancel()

	if err := s.notifyBuildStarted(ctx, projectID, taskID, runtime.ID, callbackToken); err != nil {
		slog.Warn("Build-started callback failed", "workspace", runtime.ID, "taskId", taskID, "error", err)
	}
}

func (s *Server) snapshotWorkspaceRuntime(runtime *WorkspaceRuntime) WorkspaceRuntime {
	if runtime == nil {
		return WorkspaceRuntime{}
	}
	s.workspaceMu.RLock()
	defer s.workspaceMu.RUnlock()
	return *runtime
}

func (s *Server) applyProvisionedContainerUser(workspaceID string, detected string) {
	nextUser := strings.TrimSpace(detected)
	if workspaceID == "" || nextUser == "" {
		return
	}

	s.workspaceMu.Lock()
	runtime := s.workspaces[workspaceID]
	if runtime == nil || strings.TrimSpace(runtime.ContainerUser) == nextUser {
		s.workspaceMu.Unlock()
		return
	}
	runtime.ContainerUser = nextUser
	s.workspaceMu.Unlock()

	s.rebuildWorkspacePTYManager(runtime)
}

type createWorkspaceRequest struct {
	WorkspaceID            string `json:"workspaceId"`
	Repository             string `json:"repository"`
	Branch                 string `json:"branch"`
	BaseBranch             string `json:"baseBranch,omitempty"`
	DefaultBranch          string `json:"defaultBranch,omitempty"`
	RepoProvider           string `json:"repoProvider,omitempty"`
	CloneURL               string `json:"cloneUrl,omitempty"`
	RepositoryHost         string `json:"repositoryHost,omitempty"`
	RepositoryPath         string `json:"repositoryPath,omitempty"`
	CallbackToken          string `json:"callbackToken,omitempty"`
	ProjectID              string `json:"projectId,omitempty"`
	TaskID                 string `json:"taskId,omitempty"`
	GitUserName            string `json:"gitUserName,omitempty"`
	GitUserEmail           string `json:"gitUserEmail,omitempty"`
	GitHubID               string `json:"githubId,omitempty"`
	Lightweight            bool   `json:"lightweight,omitempty"`
	DevcontainerConfigName string `json:"devcontainerConfigName,omitempty"`
	DevcontainerCache      struct {
		Registry string `json:"registry,omitempty"`
		Username string `json:"username,omitempty"`
		Password string `json:"password,omitempty"`
		Ref      string `json:"ref,omitempty"`
	} `json:"devcontainerCache,omitempty"`
}

func validateCreateWorkspaceRequest(body createWorkspaceRequest) (int, string) {
	if body.WorkspaceID == "" {
		return http.StatusBadRequest, workspaceIDRequiredMessage
	}
	if name := body.DevcontainerConfigName; name != "" {
		if strings.Contains(name, "/") || strings.Contains(name, "\\") || strings.Contains(name, "..") {
			return http.StatusBadRequest, "devcontainerConfigName must not contain path separators or '..'"
		}
	}
	return http.StatusOK, ""
}

func createWorkspaceBranch(rawBranch string) string {
	branch := strings.TrimSpace(rawBranch)
	if branch == "" {
		return "main"
	}
	return branch
}

func createWorkspaceRuntimeOptions(body createWorkspaceRequest, devcontainerConfigName string) workspaceRuntimeOpts {
	return workspaceRuntimeOpts{
		GitUserName:            strings.TrimSpace(body.GitUserName),
		GitUserEmail:           strings.TrimSpace(body.GitUserEmail),
		GitHubID:               strings.TrimSpace(body.GitHubID),
		RepoProvider:           strings.TrimSpace(body.RepoProvider),
		BaseBranch:             strings.TrimSpace(body.BaseBranch),
		CloneURL:               strings.TrimSpace(body.CloneURL),
		RepositoryHost:         strings.TrimSpace(body.RepositoryHost),
		RepositoryPath:         strings.TrimSpace(body.RepositoryPath),
		Lightweight:            lightweightOpt(body.Lightweight),
		DevcontainerConfigName: devcontainerConfigName,
		DefaultBranch:          strings.TrimSpace(body.DefaultBranch),
		ProjectID:              strings.TrimSpace(body.ProjectID),
		TaskID:                 strings.TrimSpace(body.TaskID),
		DevcontainerCache: DevcontainerCacheCredentials{
			Registry: strings.TrimSpace(body.DevcontainerCache.Registry),
			Username: strings.TrimSpace(body.DevcontainerCache.Username),
			Password: strings.TrimSpace(body.DevcontainerCache.Password),
			Ref:      strings.TrimSpace(body.DevcontainerCache.Ref),
		},
	}
}

func workspaceCreateEventDetail(body createWorkspaceRequest, branch string) map[string]interface{} {
	return map[string]interface{}{
		"workspaceId": body.WorkspaceID,
		"repository":  body.Repository,
		"branch":      branch,
	}
}

func (s *Server) hasWorkspaceCreateConflict(
	w http.ResponseWriter,
	body createWorkspaceRequest,
	repository string,
	branch string,
	devcontainerConfigName string,
) bool {
	if !s.config.IsStandaloneMode() {
		return s.maybeHandleDuplicateWorkspaceCreate(w, body.WorkspaceID, repository, branch, devcontainerConfigName, body.Lightweight)
	}

	s.workspaceMu.RLock()
	conflict := workspaceCreateConflict(s.workspaces[body.WorkspaceID], repository, branch, devcontainerConfigName, body.Lightweight)
	s.workspaceMu.RUnlock()
	if conflict == "" {
		return false
	}
	writeJSON(w, http.StatusConflict, map[string]interface{}{
		"error":       "workspace_conflict",
		"message":     conflict,
		"workspaceId": body.WorkspaceID,
	})
	return true
}

func (s *Server) handleCreateWorkspace(w http.ResponseWriter, r *http.Request) {
	var body createWorkspaceRequest

	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}

	if status, message := validateCreateWorkspaceRequest(body); message != "" {
		writeError(w, status, message)
		return
	}

	if !s.requireNodeManagementAuth(w, r, body.WorkspaceID) {
		return
	}

	// A replay only observes an admitted provision; it must not queue behind the
	// long-running bootstrap that owns lifecycle effects.
	if !s.config.IsStandaloneMode() {
		s.workspaceMu.RLock()
		current := s.workspaces[body.WorkspaceID]
		active := current != nil && current.ProvisioningActive
		s.workspaceMu.RUnlock()
		if active {
			if err := s.requireNoWorkspaceDeletion(body.WorkspaceID); err != nil {
				writeError(w, 409, err.Error())
				return
			}
			if s.maybeHandleDuplicateWorkspaceCreate(w, body.WorkspaceID, strings.TrimSpace(body.Repository), createWorkspaceBranch(body.Branch), strings.TrimSpace(body.DevcontainerConfigName), body.Lightweight) {
				return
			}
		}
	}

	lock := s.workspaceLifecycleLock(body.WorkspaceID)
	if err := lock.Lock(r.Context()); err != nil {
		writeError(w, http.StatusRequestTimeout, "workspace lifecycle operation canceled")
		return
	}
	defer lock.Unlock()
	if err := s.requireNoWorkspaceDeletion(body.WorkspaceID); err != nil {
		writeError(w, 409, err.Error())
		return
	}
	if !s.requireWorkspaceCreateEvictionState(w, body.WorkspaceID) {
		return
	}

	branch := createWorkspaceBranch(body.Branch)
	repository := strings.TrimSpace(body.Repository)
	devcontainerConfigName := strings.TrimSpace(body.DevcontainerConfigName)
	if s.hasWorkspaceCreateConflict(w, body, repository, branch, devcontainerConfigName) {
		return
	}

	runtime := s.upsertWorkspaceRuntime(
		body.WorkspaceID,
		repository,
		branch,
		"creating",
		strings.TrimSpace(body.CallbackToken),
		createWorkspaceRuntimeOptions(body, devcontainerConfigName),
	)

	if snapshot, err := s.refreshWorkspaceEvictionState(runtime); err != nil || snapshot.Status == "evicted" {
		writeError(w, http.StatusConflict, "workspace eviction state does not permit creation")
		return
	}

	if s.config.IsStandaloneMode() {
		s.handleStandaloneWorkspaceCreate(w, r, body, runtime, branch)
		return
	}

	s.handleAsyncWorkspaceCreate(w, body, runtime, branch)
}

func (s *Server) handleStandaloneWorkspaceCreate(
	w http.ResponseWriter,
	r *http.Request,
	body createWorkspaceRequest,
	runtime *WorkspaceRuntime,
	branch string,
) {
	if err := s.prepareStandaloneWorkspaceRuntime(r.Context(), runtime); err != nil {
		s.handleStandaloneWorkspaceCreateFailure(w, body, branch, err.Error())
		return
	}

	s.casWorkspaceStatus(body.WorkspaceID, []string{"creating"}, "running")
	s.notifyStandaloneWorkspaceReady(body)
	s.appendNodeEvent(body.WorkspaceID, "info", "workspace.created", "Standalone workspace runtime created", workspaceCreateEventDetail(body, branch))
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"workspaceId": runtime.ID,
		"status":      "running",
	})
}

func (s *Server) handleStandaloneWorkspaceCreateFailure(
	w http.ResponseWriter,
	body createWorkspaceRequest,
	branch string,
	errorMsg string,
) {
	s.casWorkspaceStatus(body.WorkspaceID, []string{"creating"}, "error")
	callbackToken := strings.TrimSpace(body.CallbackToken)
	if callbackToken != "" {
		ctx, cancel := context.WithTimeout(context.Background(), s.config.WorkspaceReadyCallbackTimeout)
		if callbackErr := s.notifyWorkspaceProvisioningFailed(ctx, body.WorkspaceID, callbackToken, errorMsg); callbackErr != nil {
			slog.Error("Standalone provisioning-failed callback error", "workspace", body.WorkspaceID, "error", callbackErr)
		}
		cancel()
	}
	detail := workspaceCreateEventDetail(body, branch)
	detail["error"] = errorMsg
	s.appendNodeEvent(body.WorkspaceID, "error", "workspace.provisioning_failed", "Standalone workspace provisioning failed", detail)
	writeError(w, http.StatusInternalServerError, errorMsg)
}

func (s *Server) notifyStandaloneWorkspaceReady(body createWorkspaceRequest) {
	callbackToken := strings.TrimSpace(body.CallbackToken)
	if callbackToken == "" {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), s.config.WorkspaceReadyCallbackTimeout)
	err := s.notifyWorkspaceReady(ctx, body.WorkspaceID, callbackToken, "running")
	cancel()
	if err != nil {
		s.markReadyCallbackPending(body.WorkspaceID, "running")
		slog.Warn("Standalone workspace ready callback failed; will retry on heartbeat",
			"workspace", body.WorkspaceID, "error", err)
	}
}

func (s *Server) handleAsyncWorkspaceCreate(
	w http.ResponseWriter,
	body createWorkspaceRequest,
	runtime *WorkspaceRuntime,
	branch string,
) {
	s.workspaceMu.Lock()
	if runtime.ProvisioningActive {
		s.workspaceMu.Unlock()
		slog.Warn("Workspace provisioning already in flight, returning idempotent 202",
			"workspace", runtime.ID)
		writeJSON(w, http.StatusAccepted, map[string]interface{}{
			"workspaceId": runtime.ID,
			"status":      "creating",
		})
		return
	}
	runtime.ProvisioningActive = true
	provisionRuntime := *runtime
	s.workspaceMu.Unlock()

	// Note: Per-workspace message reporter is created lazily in
	// handleStartAgentSession when the chatSessionID becomes available.
	// At workspace creation time, we only have workspaceID but not session context.
	// For boot-time reporters (auto-provisioned task nodes), the reporter was
	// already created with the correct workspaceID at server startup.
	detail := workspaceCreateEventDetail(body, branch)
	s.appendNodeEvent(body.WorkspaceID, "info", "workspace.provisioning", "Workspace provisioning started", detail)
	s.startWorkspaceProvision(
		runtime,
		provisionRuntime,
		"workspace.provisioning_failed",
		"Workspace provisioning failed",
		"workspace.created",
		"Workspace runtime created",
		detail,
		false,
	)

	writeJSON(w, http.StatusAccepted, map[string]interface{}{
		"workspaceId": runtime.ID,
		"status":      "creating",
	})
}

func (s *Server) handleStopWorkspace(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}

	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	expectedGeneration, valid := decodeWorkspaceStopGeneration(w, r)
	if !valid {
		return
	}

	lock := s.workspaceLifecycleLock(workspaceID)
	if err := lock.Lock(r.Context()); err != nil {
		writeError(w, http.StatusRequestTimeout, "workspace lifecycle operation canceled")
		return
	}
	defer lock.Unlock()

	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}

	// Validate after acquiring lifecycle ownership: this request may have waited
	// behind an admitted restart that established a successor generation.
	snapshot := s.snapshotWorkspaceRuntime(runtime)
	if expectedGeneration == nil && snapshot.EvictionGeneration != "" && !s.config.IsStandaloneMode() {
		writeError(w, http.StatusBadRequest, "workspace stop requires expectedEvictionGeneration")
		return
	}
	if expectedGeneration != nil && *expectedGeneration != snapshot.EvictionGeneration {
		writeError(w, http.StatusConflict, "workspace eviction generation changed")
		return
	}

	// CAS-style transition: only stop from valid states
	if !s.casWorkspaceStatus(workspaceID, []string{"running", "recovery", "creating", "error"}, "stopped") {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"error":   "invalid_transition",
			"message": "Workspace cannot be stopped from current state: " + runtime.Status,
		})
		return
	}

	s.cancelSecretExecutionsForOwner(workspaceID, "")
	runtime.PTY.CloseAllSessions()

	sessions := s.agentSessions.List(workspaceID)
	for _, session := range sessions {
		_, _ = s.agentSessions.Stop(workspaceID, session.ID)
		s.stopSessionHost(workspaceID, session.ID)
	}

	// Stop port scanner for this workspace.
	s.stopPortScanner(workspaceID)

	// Shut down per-workspace message reporter and telemetry collectors (final best-effort flush before cleanup).
	s.shutdownReporter(workspaceID)
	s.stopResourceHistoryForWorkspace(workspaceID, context.Background())

	// Clear persisted tabs — workspace is stopped, no live sessions remain
	if s.store != nil {
		if err := s.store.DeleteWorkspaceTabs(workspaceID); err != nil {
			slog.Warn("Failed to delete persisted tabs on workspace stop", "workspace", workspaceID, "error", err)
		}
	}

	s.appendNodeEvent(workspaceID, "info", "workspace.stopped", "Workspace stopped", nil)
	writeJSON(w, http.StatusOK, map[string]interface{}{"status": "stopped"})
}

func (s *Server) handleRestartWorkspace(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}

	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	body, ok := decodeWorkspaceReprovisionRequest(w, r)
	if !ok {
		return
	}
	runtime, snapshot, statusCode, err := s.claimWorkspaceReprovision(r.Context(), workspaceID, body, []string{"stopped", "evicted", "error"})
	if err != nil {
		writeWorkspaceReprovisionError(w, statusCode, err)
		return
	}
	s.appendNodeEvent(workspaceID, "info", "workspace.restarting", "Workspace restart started", nil)

	s.startWorkspaceProvision(
		runtime,
		snapshot,
		"workspace.restart_failed",
		"Workspace restart failed",
		"workspace.restarted",
		"Workspace restarted",
		map[string]interface{}{},
		body.CallbackToken != "",
	)
	writeJSON(w, http.StatusAccepted, map[string]interface{}{"status": "creating"})
}

func (s *Server) handleRebuildWorkspace(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}

	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	body, ok := decodeWorkspaceReprovisionRequest(w, r)
	if !ok {
		return
	}
	runtime, snapshot, statusCode, err := s.claimWorkspaceReprovision(r.Context(), workspaceID, body, []string{"running", "recovery", "error"})
	if err != nil {
		writeWorkspaceReprovisionError(w, statusCode, err)
		return
	}
	s.appendNodeEvent(workspaceID, "info", "workspace.rebuilding", "Rebuilding devcontainer", nil)

	s.startWorkspaceProvision(
		runtime,
		snapshot,
		"workspace.rebuild_failed",
		"Workspace rebuild failed",
		"workspace.rebuilt",
		"Workspace rebuilt with devcontainer",
		map[string]interface{}{},
		body.CallbackToken != "",
	)

	writeJSON(w, http.StatusAccepted, map[string]interface{}{"status": "rebuilding"})
}

func (s *Server) handleDeleteWorkspace(w http.ResponseWriter, r *http.Request) {
	s.handleSafeDeleteWorkspace(w, r)
}

func (s *Server) handleListTabs(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}

	// Accept both workspace session cookies (browser) and management tokens (control plane).
	// Also accept workspace JWT token via ?token= query param for first-load scenarios
	// before a session cookie has been established.
	if !s.requireWorkspaceOrManagementAuth(w, r, workspaceID) {
		return
	}

	if s.store == nil {
		writeJSON(w, http.StatusOK, map[string]interface{}{"tabs": []interface{}{}})
		return
	}

	tabs, err := s.store.ListTabs(workspaceID)
	if err != nil {
		slog.Error("Error listing tabs for workspace", "workspace", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to list tabs")
		return
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{"tabs": tabs})
}

// enrichedSession extends agentsessions.Session with live SessionHost state.
type enrichedSession struct {
	agentsessions.Session
	HostStatus  *string `json:"hostStatus,omitempty"`
	ViewerCount *int    `json:"viewerCount,omitempty"`
}

func (s *Server) handleListAgentSessions(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}
	// Accept both workspace session cookies (browser) and management tokens (control plane).
	if !s.requireWorkspaceOrManagementAuth(w, r, workspaceID) {
		return
	}

	sessions := s.agentSessions.List(workspaceID)
	enriched := make([]enrichedSession, len(sessions))

	for i, session := range sessions {
		enriched[i] = enrichedSession{Session: session}

		hostKey := workspaceID + ":" + session.ID
		s.sessionHostMu.Lock()
		host := s.sessionHosts[hostKey]
		s.sessionHostMu.Unlock()

		if host != nil {
			status := string(host.Status())
			viewers := host.ViewerCount()
			enriched[i].HostStatus = &status
			enriched[i].ViewerCount = &viewers
		}
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"sessions": enriched,
	})
}

func (s *Server) handleCreateAgentSession(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	var body struct {
		SessionID       string                           `json:"sessionId"`
		Label           string                           `json:"label"`
		ChatSessionID   string                           `json:"chatSessionId"` // Chat session ID for message routing (warm node reuse)
		ProjectID       string                           `json:"projectId"`     // Project ID for late-init of message reporter (manual nodes)
		McpServers      []acp.McpServerEntry             `json:"mcpServers,omitempty"`
		AcpInteractions *acp.AcpInteractionRuntimeConfig `json:"acpInteractions,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if strings.TrimSpace(body.SessionID) == "" {
		writeError(w, http.StatusBadRequest, "sessionId is required")
		return
	}
	if body.AcpInteractions != nil {
		if err := acp.ValidateAcpInteractionRuntimeConfig(*body.AcpInteractions); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	}

	chatSID := strings.TrimSpace(body.ChatSessionID)
	projectID := strings.TrimSpace(body.ProjectID)
	mcpServers, err := normalizeMcpServers(body.McpServers)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	finishCreate, err := s.beginSessionCreation(r.Context(), workspaceID, strings.TrimSpace(body.SessionID))
	if err != nil {
		writeError(w, http.StatusConflict, "session creation wait canceled")
		return
	}
	defer finishCreate()

	// A persisted tab does not retain immutable bootstrap provenance. Refuse
	// automatic replay after restart before changing reporter/routing state.
	if _, exists := s.agentSessions.Get(workspaceID, strings.TrimSpace(body.SessionID)); !exists && s.store != nil {
		tabs, err := s.store.ListTabs(workspaceID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "cannot verify persisted session identity")
			return
		}
		for _, tab := range tabs {
			if _, known := s.agentSessions.Get(workspaceID, strings.TrimSpace(body.SessionID)); tab.ID == strings.TrimSpace(body.SessionID) && !known {
				writeError(w, http.StatusConflict, "persisted session requires reconnect before bootstrap retry")
				return
			}
		}
	}
	idempotencyKey := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	s.sessionHostMu.Lock()
	if s.startupDiscardPending[workspaceID] {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusConflict, "workspace startup teardown is pending")
		return
	}
	if _, exists := s.agentSessions.Get(workspaceID, strings.TrimSpace(body.SessionID)); !exists && s.workspaceRestorePendingLocked(workspaceID) {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusConflict, "workspace snapshot restore is in progress")
		return
	}
	if s.requestProjectConflicts(workspaceID, projectID) {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusBadRequest, "projectId does not match the workspace's project")
		return
	}
	session, idempotentHit, err := s.agentSessions.CreateRouted(workspaceID, strings.TrimSpace(body.SessionID), strings.TrimSpace(body.Label), idempotencyKey, projectID, chatSID)
	s.sessionHostMu.Unlock()
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if idempotentHit {
		finishCreate()
		writeJSON(w, http.StatusCreated, session)
		return
	}

	// Store project/chat identity for heartbeat and eviction snapshots.
	if projectID != "" || chatSID != "" {
		var updated *WorkspaceRuntime
		s.workspaceMu.Lock()
		if rt, ok := s.workspaces[workspaceID]; ok {
			if projectID != "" {
				rt.ProjectID = projectID
			}
			if chatSID != "" {
				rt.ChatSessionID = chatSID
			}
			rt.UpdatedAt = nowUTC()
			copy := *rt
			updated = &copy
		}
		s.workspaceMu.Unlock()
		if updated != nil && updated.Repository != "" {
			s.persistWorkspaceMetadata(updated)
		}
		if updated != nil {
			s.ensureResourceHistoryForRuntime(updated)
		}
	}

	// Ensure a per-workspace message reporter exists for this workspace.
	// This handles both:
	// - Auto-provisioned nodes: reporter may already exist from boot time
	// - Manually provisioned nodes: reporter created here on first agent session
	// - Warm node reuse: reporter already exists but session ID needs updating
	if chatSID != "" && projectID != "" {
		r := s.getOrCreateReporter(workspaceID, projectID, chatSID)
		if r != nil {
			// Always update session ID: handles warm-node reuse where the workspace
			// is reused for a new task with a different chatSessionID. SetSessionID
			// clears stale outbox messages from the previous session.
			r.SetSessionID(chatSID)
		}
	}

	s.registerSessionMcpServers(workspaceID, session.ID, mcpServers)
	if body.AcpInteractions != nil {
		s.sessionHostMu.Lock()
		if s.sessionManualInteractionConfig == nil {
			s.sessionManualInteractionConfig = make(map[string]acp.AcpInteractionRuntimeConfig)
		}
		s.sessionManualInteractionConfig[workspaceID+":"+session.ID] = *body.AcpInteractions
		s.sessionHostMu.Unlock()
	}

	if !idempotentHit {
		s.appendNodeEvent(workspaceID, "info", "agent_session.created", "Agent session created", map[string]interface{}{"sessionId": session.ID})

		// Persist chat tab for cross-device continuity
		if s.store != nil {
			tabCount, _ := s.store.TabCount(workspaceID)
			if err := s.store.InsertTab(persistence.Tab{
				ID:          session.ID,
				WorkspaceID: workspaceID,
				Type:        "chat",
				Label:       session.Label,
				AgentID:     "", // Agent ID is inferred from label currently
				SortOrder:   tabCount,
			}); err != nil {
				slog.Warn("Failed to persist chat tab", "error", err)
			}
		}
	}

	finishCreate()
	writeJSON(w, http.StatusCreated, session)
}

// handleStartAgentSession starts an agent process and sends an initial prompt
// for a previously created agent session. This is the missing link for task-driven
// workspaces: the control plane creates the session (handleCreateAgentSession),
// then starts the agent with the task description as the initial prompt.
//
// The agent starts and runs headlessly — no browser WebSocket is required.
// When a browser connects later, it receives full message replay.
// The OnPromptComplete callback reports task status without publishing repository changes.
func (s *Server) handleStartAgentSession(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId and sessionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	var body struct {
		ProtocolVersion  int                  `json:"protocolVersion,omitempty"`
		DeliveryID       string               `json:"deliveryId,omitempty"`
		MessageID        string               `json:"messageId,omitempty"`
		AgentType        string               `json:"agentType"`
		InitialPrompt    string               `json:"initialPrompt"`
		McpServers       []acp.McpServerEntry `json:"mcpServers,omitempty"`
		SettingsResolved bool                 `json:"settingsResolved,omitempty"`
		Model            string               `json:"model,omitempty"`
		PermissionMode   string               `json:"permissionMode,omitempty"`
		Effort           string               `json:"effort,omitempty"`
		OpencodeProvider string               `json:"opencodeProvider,omitempty"`
		OpencodeBaseURL  string               `json:"opencodeBaseUrl,omitempty"`
		ProjectID        string               `json:"projectId,omitempty"`
		TaskID           string               `json:"taskId,omitempty"`
		TaskMode         string               `json:"taskMode,omitempty"`
		// Only the control plane's initial Instant launch may authorize dropping an unstarted workspace.
		FreshWorkspace  bool                            `json:"freshWorkspace,omitempty"`
		AcpInteractions acp.AcpInteractionRuntimeConfig `json:"acpInteractions,omitempty"`
		// InjectedInstructions is SAM-managed system-injected prompt text (e.g. the
		// get_instructions reminder). Delivered to the agent as model input but
		// mirrored as a separate origin="system" user message the UI collapses.
		InjectedInstructions string `json:"injectedInstructions,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if strings.TrimSpace(body.AgentType) == "" {
		writeError(w, http.StatusBadRequest, "agentType is required")
		return
	}
	if strings.TrimSpace(body.InitialPrompt) == "" {
		writeError(w, http.StatusBadRequest, "initialPrompt is required")
		return
	}
	if err := acp.ValidateAcpInteractionRuntimeConfig(body.AcpInteractions); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	body.DeliveryID = strings.TrimSpace(body.DeliveryID)
	body.MessageID = strings.TrimSpace(body.MessageID)
	if body.DeliveryID != "" {
		if body.ProtocolVersion != vmExecutionProtocolVersion {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{
				"error":             "unsupported_protocol_version",
				"supportedVersions": []int{vmExecutionProtocolVersion},
			})
			return
		}
		if !validExecutionProtocolID(body.DeliveryID, maxDeliveryIDLength) {
			writeError(w, http.StatusBadRequest, "deliveryId has an invalid format")
			return
		}
	}

	session, exists := s.agentSessions.Get(workspaceID, sessionID)
	if !exists {
		writeError(w, http.StatusNotFound, "session not found")
		return
	}
	if session.Status != agentsessions.StatusRunning {
		writeError(w, http.StatusConflict, "session is not running")
		return
	}

	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}

	hostKey := workspaceID + ":" + sessionID
	mcpServers, err := normalizeMcpServers(body.McpServers)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	startFingerprint := evictionStartFingerprint(body)
	if s.respondToEvictionOwnedStart(w, workspaceID, sessionID, startFingerprint, body.ProtocolVersion, body.DeliveryID, agentStartDeliveryFingerprint(body.ProtocolVersion, body.MessageID, body.InitialPrompt, body.InjectedInstructions, body.AcpInteractions)) {
		return
	}
	// Always store profile overrides so getOrCreateSessionHost can apply them.
	// Even empty overrides are stored to distinguish "no profile" from "not set".
	s.sessionHostMu.Lock()
	if s.startupDiscardPending[workspaceID] {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusConflict, "workspace startup teardown is pending")
		return
	}
	if s.workspaceRestorePendingLocked(workspaceID) || s.workspaceCreationPendingLocked(workspaceID) {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusConflict, "workspace session bootstrap is in progress")
		return
	}
	if s.requestProjectConflicts(workspaceID, body.ProjectID) {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusBadRequest, "projectId does not match the workspace's project")
		return
	}
	if s.sessionTaskCtx == nil {
		s.sessionTaskCtx = make(map[string]taskCallbackContext)
	}
	s.sessionProfileOvr[hostKey] = profileOverrides{
		StartFingerprint: s.sessionProfileOvr[hostKey].StartFingerprint,
		SettingsResolved: body.SettingsResolved,
		Model:            body.Model,
		PermissionMode:   body.PermissionMode,
		Effort:           body.Effort,
		OpencodeProvider: body.OpencodeProvider,
		OpencodeBaseURL:  body.OpencodeBaseURL,
	}
	taskID := strings.TrimSpace(body.TaskID)
	projectIDForTask := strings.TrimSpace(body.ProjectID)
	if projectIDForTask == "" {
		projectIDForTask = strings.TrimSpace(runtime.ProjectID)
	}
	if taskID != "" && projectIDForTask != "" {
		taskMode := strings.TrimSpace(body.TaskMode)
		if taskMode == "" {
			taskMode = config.TaskModeTask
		}
		s.sessionTaskCtx[hostKey] = taskCallbackContext{
			ProjectID:      projectIDForTask,
			TaskID:         taskID,
			WorkspaceID:    workspaceID,
			TaskMode:       taskMode,
			FreshWorkspace: body.FreshWorkspace,
		}
	} else {
		delete(s.sessionTaskCtx, hostKey)
	}
	s.sessionHostMu.Unlock()
	if taskID != "" && projectIDForTask != "" {
		s.updateResourceHistoryAttribution(workspaceID, projectIDForTask, "", taskID)
	}
	s.registerSessionMcpServers(workspaceID, sessionID, mcpServers)
	if body.Model != "" || body.PermissionMode != "" || body.Effort != "" || body.OpencodeProvider != "" || body.OpencodeBaseURL != "" {
		slog.Info("Profile overrides registered for agent session",
			"workspace", workspaceID, "session", sessionID,
			"model", body.Model, "permissionMode", body.PermissionMode, "effort", body.Effort,
			"opencodeProvider", body.OpencodeProvider,
			"opencodeBaseUrl", body.OpencodeBaseURL)
	}

	// Create or retrieve the SessionHost for this session.
	host := s.getOrCreateSessionHost(hostKey, workspaceID, sessionID, session, runtime, "")
	if host == nil {
		writeError(w, http.StatusConflict, "workspace snapshot restore is in progress")
		return
	}
	s.refreshSessionSAMEnv(host, hostKey, workspaceID, session, runtime)
	s.appendNodeEvent(workspaceID, "info", "agent_session.starting", "Starting agent with initial prompt", map[string]interface{}{
		"sessionId": sessionID,
		"agentType": body.AgentType,
	})

	if body.DeliveryID != "" {
		hash := agentStartDeliveryFingerprint(body.ProtocolVersion, body.MessageID,
			body.InitialPrompt, body.InjectedInstructions, body.AcpInteractions)
		receipt, _, conflict, receiptErr := s.store.AcceptPromptDelivery(workspaceID, sessionID,
			body.DeliveryID, body.ProtocolVersion, hash)
		if receiptErr != nil {
			writeError(w, http.StatusInternalServerError, "failed to persist prompt receipt")
			return
		}
		if conflict {
			writeJSON(w, http.StatusConflict, versionedPromptResponse{
				Status: "conflict", SessionID: sessionID, Receipt: receipt,
			})
			return
		}
		if receipt.State != persistence.PromptReceiptAccepted {
			receipt, receiptErr = s.store.GetPromptDelivery(workspaceID, sessionID,
				body.DeliveryID, s.executionRuntimeID)
			if receiptErr != nil {
				writeError(w, http.StatusInternalServerError, "failed to reconcile prompt receipt")
				return
			}
			writeJSON(w, http.StatusOK, versionedPromptResponse{
				Status: "duplicate", SessionID: sessionID, Receipt: receipt,
			})
			return
		}
		receipt, claimed, claimErr := s.store.ClaimPromptDelivery(workspaceID, sessionID,
			body.DeliveryID, s.executionRuntimeID)
		if claimErr != nil || !claimed {
			writeJSON(w, http.StatusConflict, versionedPromptResponse{
				Status: "not_ready", SessionID: sessionID, Receipt: receipt,
			})
			return
		}
		host.ConfigureAcpInteractions(body.AcpInteractions)
		observer := s.promptReceiptObserver(workspaceID, sessionID, body.DeliveryID)
		go s.startAgentWithPromptObserved(host, workspaceID, sessionID, body.AgentType,
			body.InitialPrompt, body.InjectedInstructions, body.MessageID, observer, startFingerprint)
		writeJSON(w, http.StatusAccepted, versionedPromptResponse{
			Status: "accepted", SessionID: sessionID, Receipt: receipt,
		})
		return
	}

	// Start agent and send initial prompt in a background goroutine.
	// The endpoint returns 202 immediately — the agent runs asynchronously.
	host.ConfigureAcpInteractions(body.AcpInteractions)
	go s.startAgentWithPrompt(host, workspaceID, sessionID, body.AgentType, body.InitialPrompt, body.InjectedInstructions, startFingerprint)

	writeJSON(w, http.StatusAccepted, map[string]interface{}{
		"status":    "starting",
		"sessionId": sessionID,
	})
}

func buildInitialPromptParams(initialPrompt, injectedInstructions string) ([]byte, error) {
	return buildInitialPromptParamsWithMessageID(initialPrompt, injectedInstructions, "")
}

func buildInitialPromptParamsWithMessageID(initialPrompt, injectedInstructions, messageID string) ([]byte, error) {
	promptBlocks := []map[string]interface{}{
		{"type": "text", "text": initialPrompt},
	}
	if strings.TrimSpace(injectedInstructions) != "" {
		promptBlocks = append(promptBlocks, map[string]interface{}{
			"type":  "text",
			"text":  injectedInstructions,
			"_meta": map[string]interface{}{acp.MetaOriginKey: acp.OriginSystem},
		})
	}
	return json.Marshal(map[string]interface{}{
		"messageId": messageID,
		"prompt":    promptBlocks,
	})
}

// startAgentWithPrompt runs SelectAgent and then sends the initial prompt.
// Called as a goroutine from handleStartAgentSession.
func (s *Server) startAgentWithPrompt(host *acp.SessionHost, workspaceID, sessionID, agentType, initialPrompt, injectedInstructions string, fingerprints ...string) {
	s.startAgentWithPromptObserved(host, workspaceID, sessionID, agentType, initialPrompt, injectedInstructions, "", nil, fingerprints...)
}

func (s *Server) startAgentWithPromptObserved(host *acp.SessionHost, workspaceID, sessionID, agentType, initialPrompt, injectedInstructions, messageID string, observer acp.PromptTerminalObserver, fingerprints ...string) {
	ctx := context.Background()
	// Capture start authority before SelectAgent performs asynchronous I/O.
	s.sessionHostMu.Lock()
	freshWorkspace := s.sessionTaskCtx[workspaceID+":"+sessionID].FreshWorkspace
	s.sessionHostMu.Unlock()

	// Idempotency: if the host is already prompting, a prompt is in progress —
	// do not send a duplicate. If already ready, skip agent selection.
	currentStatus := host.Status()
	if currentStatus == acp.HostPrompting {
		slog.Info("Agent already processing a prompt, skipping duplicate",
			"workspace", workspaceID, "session", sessionID)
		if observer != nil {
			observer("error", errors.New("agent is already processing another prompt"))
		}
		return
	}
	if currentStatus == acp.HostReady {
		slog.Info("Agent already running, skipping SelectAgent",
			"workspace", workspaceID, "session", sessionID)
	} else {
		host.SelectAgent(ctx, agentType)

		if host.Status() != acp.HostReady {
			errMsg := "Agent failed to start for task-driven session"
			slog.Error(errMsg, "workspace", workspaceID, "session", sessionID, "status", string(host.Status()))
			s.appendNodeEvent(workspaceID, "error", "agent_session.start_failed", errMsg, map[string]interface{}{
				"sessionId": sessionID,
				"agentType": agentType,
			})

			// Fire the completion callback with error so the control plane
			// can transition the task to failed.
			promptErr := fmt.Errorf("%s: agent status is %s", errMsg, host.Status())
			if cb := host.OnPromptCompleteCallback(); cb != nil {
				// A fresh rejected handshake has no work to preserve. A restart
				// of an existing session must keep the normal preservation path.
				stopReason := fatalErrorStopReason
				s.sessionHostMu.Lock()
				key := workspaceID + ":" + sessionID
				start := s.sessionTaskCtx[key]
				// One-shot authority. A sibling admitted during SelectAgent makes
				// the whole workspace ineligible, even if that sibling has stopped.
				s.sessionTaskCtx[key] = taskCallbackContext{ProjectID: start.ProjectID, TaskID: start.TaskID, WorkspaceID: start.WorkspaceID, TaskMode: start.TaskMode}
				if freshWorkspace && start.FreshWorkspace && currentStatus == acp.HostIdle &&
					!s.startupDiscardPending[workspaceID] && s.agentSessions.IsSolePristineSession(workspaceID, sessionID) && host.RetireFailedStartup() {
					if s.startupDiscardPending == nil {
						s.startupDiscardPending = make(map[string]bool)
					}
					// Session creation/start hold this same mutex, closing the
					// observation-to-callback window without holding a lock over I/O.
					s.startupDiscardPending[workspaceID] = true
					stopReason = agentStartupFailedStopReason
				}
				s.sessionHostMu.Unlock()
				cb(stopReason, promptErr)
			}
			if observer != nil {
				observer("error", promptErr)
			}
			return
		}
	}

	slog.Info("Agent ready, sending initial prompt",
		"workspace", workspaceID, "session", sessionID, "agentType", agentType)
	s.appendNodeEvent(workspaceID, "info", "agent_session.prompt_sent", "Sending initial task prompt to agent", map[string]interface{}{
		"sessionId": sessionID,
		"agentType": agentType,
	})

	// Build JSON-RPC params matching what HandlePrompt expects. The visible task
	// prompt is one block; SAM-injected instructions (e.g. the get_instructions
	// reminder) are a SEPARATE block carrying the origin marker in _meta. Both are
	// sent to the agent as model input, but the injected block is mirrored as a
	// distinct origin="system" user message the UI collapses. The marker rides the
	// INBOUND JSON-RPC params (parsed by parsePromptBlocks) — it is read in-process
	// before any SDK marshaling, so it reaches persistence even though the SDK
	// strips _meta on outbound serialization.
	promptParams, err := buildInitialPromptParamsWithMessageID(initialPrompt, injectedInstructions, messageID)
	if err != nil {
		slog.Error("Failed to encode initial prompt", "workspace", workspaceID, "session", sessionID, "error", err)
		if observer != nil {
			observer("error", err)
		}
		if cb := host.OnPromptCompleteCallback(); cb != nil {
			cb("error", err)
		}
		return
	}
	syntheticReqID, _ := json.Marshal("server-initiated-1")

	// HandlePrompt blocks until the agent completes. The OnPromptComplete
	// callback fires automatically, reporting task status without publishing repository changes.
	// trustedSource=true: this is the SAM-built initial task prompt, the only
	// legitimate origin=system producer (the injected instructions block).
	accepted, ok := host.AcceptPrompt(ctx, syntheticReqID, promptParams, "server", true, "", observer)
	if !ok {
		if observer == nil {
			return
		}
		promptErr := errors.New("initial prompt was not accepted by the session host")
		observer("error", promptErr)
		if cb := host.OnPromptCompleteCallback(); cb != nil {
			cb("error", promptErr)
		}
		return
	}
	if len(fingerprints) > 0 {
		s.rememberSessionStartFingerprint(workspaceID+":"+sessionID, fingerprints[0])
	}
	accepted.Run()
}

// handleSendPrompt sends a follow-up prompt to a running agent session.
// Called by the control plane when a user sends a follow-up message in the chat UI.
// The prompt is dispatched asynchronously — the endpoint returns 202 immediately
// and responses flow back through the message reporter.
func (s *Server) handleSendPrompt(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId and sessionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	var body sendPromptRequest
	if !decodePromptRequestBody(w, r, &body) {
		return
	}
	body.Prompt = strings.TrimSpace(body.Prompt)
	body.MessageID = strings.TrimSpace(body.MessageID)
	body.DeliveryID = strings.TrimSpace(body.DeliveryID)
	if body.Prompt == "" {
		writeError(w, http.StatusBadRequest, "prompt is required")
		return
	}
	if body.DeliveryID != "" {
		if body.ProtocolVersion != vmExecutionProtocolVersion {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{
				"error":             "unsupported_protocol_version",
				"supportedVersions": []int{vmExecutionProtocolVersion},
			})
			return
		}
		if !validExecutionProtocolID(body.DeliveryID, maxDeliveryIDLength) {
			writeError(w, http.StatusBadRequest, "deliveryId has an invalid format")
			return
		}
	}

	// Look up the existing SessionHost for this session.
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	host := s.sessionHosts[hostKey]
	s.sessionHostMu.Unlock()

	if host == nil {
		writeError(w, http.StatusNotFound, "no active agent session found")
		return
	}

	// Legacy callers retain the historical status response. Versioned callers
	// reserve the SessionHost synchronously below so status and invocation cannot
	// race two accepted deliveries.
	status := host.Status()
	if body.DeliveryID == "" && status == acp.HostPrompting {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"status":  "busy",
			"message": "Agent is already processing a prompt",
		})
		return
	}
	if body.DeliveryID == "" && status != acp.HostReady {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"status":  string(status),
			"message": "Agent is not ready for prompts",
		})
		return
	}

	// Build JSON-RPC params matching what HandlePrompt expects.
	promptParams, _ := json.Marshal(map[string]interface{}{
		"messageId": body.MessageID,
		"prompt": []map[string]string{
			{"type": "text", "text": body.Prompt},
		},
	})
	syntheticReqID, _ := json.Marshal("control-plane-followup")

	s.appendNodeEvent(workspaceID, "info", "agent_session.followup_prompt", "Sending follow-up prompt to agent", map[string]interface{}{
		"sessionId": sessionID,
		"messageId": body.MessageID,
	})

	if body.DeliveryID != "" {
		s.handleVersionedPromptDelivery(w, host, workspaceID, sessionID, body.ProtocolVersion,
			body.DeliveryID, body.MessageID, body.Prompt, syntheticReqID, promptParams)
		return
	}

	// Dispatch asynchronously — HandlePrompt blocks until the agent completes.
	// trustedSource=false: a follow-up carries the user's own message text and
	// must not be able to mark itself origin=system.
	go host.HandlePrompt(context.Background(), syntheticReqID, promptParams, "control-plane", false)

	writeJSON(w, http.StatusAccepted, map[string]interface{}{
		"status":    "prompting",
		"sessionId": sessionID,
	})
}

func promptDeliveryFingerprint(protocolVersion int, messageID, prompt string) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("%d\x00%s\x00%s", protocolVersion, messageID, prompt)))
	return fmt.Sprintf("%x", sum[:])
}

func agentStartDeliveryFingerprint(
	protocolVersion int,
	messageID string,
	prompt string,
	injectedInstructions string,
	interactions acp.AcpInteractionRuntimeConfig,
) string {
	encodedInteractions, _ := json.Marshal(interactions)
	return promptDeliveryFingerprint(protocolVersion, messageID,
		prompt+"\x00"+injectedInstructions+"\x00"+string(encodedInteractions))
}

type versionedPromptResponse struct {
	Status    string                            `json:"status"`
	SessionID string                            `json:"sessionId"`
	Receipt   persistence.PromptDeliveryReceipt `json:"receipt"`
}

func writeVersionedPromptResponse(
	w http.ResponseWriter,
	statusCode int,
	status, sessionID string,
	receipt persistence.PromptDeliveryReceipt,
) {
	writeJSON(w, statusCode, versionedPromptResponse{
		Status: status, SessionID: sessionID, Receipt: receipt,
	})
}

func (s *Server) handleVersionedPromptDelivery(
	w http.ResponseWriter,
	host *acp.SessionHost,
	workspaceID, sessionID string,
	protocolVersion int,
	deliveryID, messageID, prompt string,
	reqID, promptParams json.RawMessage,
) {
	hash := promptDeliveryFingerprint(protocolVersion, messageID, prompt)
	receipt, _, conflict, err := s.store.AcceptPromptDelivery(workspaceID, sessionID,
		deliveryID, protocolVersion, hash)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to persist prompt receipt")
		return
	}
	if conflict {
		writeVersionedPromptResponse(w, http.StatusConflict, "conflict", sessionID, receipt)
		return
	}
	if receipt.State != persistence.PromptReceiptAccepted {
		receipt, err = s.store.GetPromptDelivery(workspaceID, sessionID, deliveryID, s.executionRuntimeID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to reconcile prompt receipt")
			return
		}
		writeVersionedPromptResponse(w, http.StatusOK, "duplicate", sessionID, receipt)
		return
	}

	observer := s.promptReceiptObserver(workspaceID, sessionID, deliveryID)
	accepted, ok := host.AcceptPrompt(context.Background(), reqID, promptParams,
		"control-plane", false, deliveryID, observer)
	if !ok {
		receipt.RuntimeIdentity = s.executionRuntimeID
		writeVersionedPromptResponse(w, http.StatusConflict, "not_ready", sessionID, receipt)
		return
	}
	receipt, claimed, err := s.store.ClaimPromptDelivery(workspaceID, sessionID,
		deliveryID, s.executionRuntimeID)
	if err != nil || !claimed {
		claimErr := err
		if claimErr == nil {
			claimErr = errors.New("delivery receipt was not claimable")
		}
		accepted.Abort(claimErr)
		writeVersionedPromptResponse(w, http.StatusConflict, "not_ready", sessionID, receipt)
		return
	}

	go accepted.Run()
	writeVersionedPromptResponse(w, http.StatusAccepted, "accepted", sessionID, receipt)
}

func (s *Server) promptReceiptObserver(workspaceID, sessionID, deliveryID string) acp.PromptTerminalObserver {
	return func(stopReason string, promptErr error) {
		errorCode := ""
		if promptErr != nil {
			errorCode = "prompt_terminal_error"
		}
		if err := s.store.CompletePromptDelivery(workspaceID, sessionID, deliveryID,
			s.executionRuntimeID, stopReason, errorCode); err != nil {
			slog.Error("Failed to complete prompt delivery receipt", "workspace", workspaceID,
				"session", sessionID, "deliveryId", deliveryID, "error", err)
		}
	}
}

func (s *Server) handleGetPromptReceipt(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	deliveryID := strings.TrimSpace(r.PathValue("deliveryId"))
	if workspaceID == "" || sessionID == "" || !validExecutionProtocolID(deliveryID, maxDeliveryIDLength) {
		writeError(w, http.StatusBadRequest, "workspaceId, sessionId, and deliveryId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	receipt, err := s.store.GetPromptDelivery(workspaceID, sessionID, deliveryID, s.executionRuntimeID)
	if errors.Is(err, sql.ErrNoRows) {
		s.writePromptReceiptNotFound(w, deliveryID)
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read prompt receipt")
		return
	}
	writeJSON(w, http.StatusOK, receipt)
}

func (s *Server) writePromptReceiptNotFound(w http.ResponseWriter, deliveryID string) {
	writeJSON(w, http.StatusNotFound, persistence.PromptDeliveryReceipt{
		DeliveryID: deliveryID, State: "not_found", RuntimeIdentity: s.executionRuntimeID,
	})
}

type acpInteractionAnswerRequest struct {
	ProtocolVersion int                              `json:"protocolVersion"`
	InteractionID   string                           `json:"interactionId"`
	Generation      string                           `json:"generation"`
	RuntimeIdentity string                           `json:"runtimeIdentity"`
	Decision        acp.AcpInteractionAnswerDecision `json:"decision"`
}

type acpInteractionAnswerResponse struct {
	Status          string `json:"status"`
	InteractionID   string `json:"interactionId"`
	Generation      string `json:"generation"`
	RuntimeIdentity string `json:"runtimeIdentity"`
}

func (s *Server) handleAcpInteractionAnswer(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	interactionID := strings.TrimSpace(r.PathValue("interactionId"))
	if workspaceID == "" || sessionID == "" || interactionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId, sessionId, and interactionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	host := s.sessionHosts[hostKey]
	s.sessionHostMu.Unlock()
	if host == nil || host.Status() == acp.HostStopped || host.Status() == acp.HostError {
		writeError(w, http.StatusNotFound, "no active agent session found")
		return
	}

	var body acpInteractionAnswerRequest
	r.Body = http.MaxBytesReader(w, r.Body, host.AcpInteractionResponseMaxBytes())
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	body.InteractionID = strings.TrimSpace(body.InteractionID)
	body.Generation = strings.TrimSpace(body.Generation)
	body.RuntimeIdentity = strings.TrimSpace(body.RuntimeIdentity)
	if body.ProtocolVersion != vmExecutionProtocolVersion {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{
			"error":             "unsupported_protocol_version",
			"supportedVersions": []int{vmExecutionProtocolVersion},
		})
		return
	}
	if body.InteractionID != interactionID || !validExecutionProtocolID(body.InteractionID, maxAcpInteractionIDLength) {
		writeError(w, http.StatusBadRequest, "interactionId has an invalid format")
		return
	}
	if _, err := uuid.Parse(body.InteractionID); err != nil {
		writeError(w, http.StatusBadRequest, "interactionId must be a UUID")
		return
	}
	if !validExecutionProtocolID(body.Generation, maxAcpInteractionGenerationLength) {
		writeError(w, http.StatusBadRequest, "generation has an invalid format")
		return
	}
	if _, err := uuid.Parse(body.Generation); err != nil {
		writeError(w, http.StatusBadRequest, "generation must be a UUID")
		return
	}
	if err := acp.ValidateAcpInteractionDecision(body.Decision); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if body.RuntimeIdentity != s.executionRuntimeID {
		writeJSON(w, http.StatusConflict, acpInteractionAnswerResponse{
			Status:          "stale_generation",
			InteractionID:   body.InteractionID,
			Generation:      body.Generation,
			RuntimeIdentity: s.executionRuntimeID,
		})
		return
	}

	status := host.ResolveAcpInteractionAnswer(body.InteractionID, body.Generation, body.Decision)
	writeJSON(w, http.StatusOK, acpInteractionAnswerResponse{
		Status:          status,
		InteractionID:   body.InteractionID,
		Generation:      body.Generation,
		RuntimeIdentity: s.executionRuntimeID,
	})
}

func (s *Server) handleAgentCapabilities(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	writeJSON(w, http.StatusOK, s.agentCapabilities())
}

func (s *Server) agentCapabilities() map[string]interface{} {
	return map[string]interface{}{
		"protocolVersion": vmExecutionProtocolVersion,
		"runtimeIdentity": s.executionRuntimeID,
		"sessionRuntimeContract": map[string]interface{}{
			"supported": true,
			"version":   1,
		},
		"promptReceipts": map[string]interface{}{
			"supported": true,
			"lookup":    true,
			"states": []string{persistence.PromptReceiptAccepted, persistence.PromptReceiptInFlight,
				persistence.PromptReceiptCompleted, persistence.PromptReceiptAmbiguous},
		},
		"interactions": map[string]interface{}{
			"supported":         true,
			"version":           acpInteractionCapabilityVersion,
			"answerEndpoint":    true,
			"permissionBridge":  true,
			"formBridge":        true,
			"urlBridge":         true,
			"deliverySemantics": "best_effort_no_wake",
			"noWaiterStatus":    "no_waiter",
			"staleStatus":       "stale_generation",
		},
		"steering": steeringCapability(),
		// Restart/rebuild accept a delivered callbackToken and rotate sam-mcp tokens.
		"callbackTokenRotation": true,
		"checkpointRollover": map[string]interface{}{
			"supported": true,
			"automatic": false,
			"states": []string{persistence.RolloverAccepted, persistence.RolloverInProgress,
				persistence.RolloverCompleted, persistence.RolloverSuperseded, persistence.RolloverFailed},
			"defaultGraceMs":     s.config.ACPCheckpointPreemptGrace.Milliseconds(),
			"maxGraceMs":         s.config.ACPCheckpointPreemptMaxGrace.Milliseconds(),
			"operationTimeoutMs": s.config.ACPCheckpointRolloverTimeout.Milliseconds(),
		},
	}
}

func (s *Server) handleCheckpointRollover(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId and sessionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	var body struct {
		ProtocolVersion int    `json:"protocolVersion"`
		OperationID     string `json:"operationId"`
		GraceMs         *int64 `json:"graceMs,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	body.OperationID = strings.TrimSpace(body.OperationID)
	if body.ProtocolVersion != vmExecutionProtocolVersion {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{
			"error":             "unsupported_protocol_version",
			"supportedVersions": []int{vmExecutionProtocolVersion},
		})
		return
	}
	if !validExecutionProtocolID(body.OperationID, maxRolloverOperationIDLength) {
		writeError(w, http.StatusBadRequest, "operationId has an invalid format")
		return
	}
	grace := s.config.ACPCheckpointPreemptGrace
	if body.GraceMs != nil {
		if *body.GraceMs < 0 {
			writeError(w, http.StatusBadRequest, "graceMs must be non-negative")
			return
		}
		if *body.GraceMs > s.config.ACPCheckpointPreemptMaxGrace.Milliseconds() {
			writeError(w, http.StatusBadRequest, "graceMs exceeds the advertised maximum")
			return
		}
		grace = time.Duration(*body.GraceMs) * time.Millisecond
	}
	if grace > s.config.ACPCheckpointPreemptMaxGrace {
		writeError(w, http.StatusBadRequest, "graceMs exceeds the advertised maximum")
		return
	}

	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	host := s.sessionHosts[hostKey]
	s.sessionHostMu.Unlock()
	if host == nil {
		writeError(w, http.StatusNotFound, "no active agent session found")
		return
	}
	hash := promptDeliveryFingerprint(body.ProtocolVersion, body.OperationID, grace.String())
	op, _, conflict, err := s.store.AcceptCheckpointRollover(workspaceID, sessionID,
		body.OperationID, body.ProtocolVersion, hash)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to persist rollover operation")
		return
	}
	if conflict {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"error":       "operation_id_conflict",
			"operationId": body.OperationID,
		})
		return
	}
	if op.State != persistence.RolloverAccepted {
		op, err = s.store.GetCheckpointRollover(workspaceID, sessionID, body.OperationID, s.executionRuntimeID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to reconcile rollover operation")
			return
		}
		writeJSON(w, http.StatusOK, op)
		return
	}
	op, started, err := s.store.StartCheckpointRollover(workspaceID, sessionID,
		body.OperationID, s.executionRuntimeID)
	if err != nil || !started {
		writeError(w, http.StatusConflict, "rollover operation could not be started")
		return
	}
	go s.runCheckpointRollover(host, workspaceID, sessionID, body.OperationID, grace)
	writeJSON(w, http.StatusAccepted, op)
}

func (s *Server) runCheckpointRollover(host *acp.SessionHost, workspaceID, sessionID, operationID string, grace time.Duration) {
	ctx, cancel := context.WithTimeout(context.Background(), s.config.ACPCheckpointRolloverTimeout)
	defer cancel()
	result, err := host.CheckpointRollover(ctx, grace)
	state := result.State
	if state == "" {
		state = persistence.RolloverFailed
		result.ErrorCode = "rollover_failed"
		result.ErrorMessage = "checkpoint rollover failed"
	}
	if err != nil && result.ErrorMessage == "" {
		result.ErrorMessage = "checkpoint rollover failed"
	}
	if persistErr := s.store.CompleteCheckpointRollover(workspaceID, sessionID, operationID,
		s.executionRuntimeID, state, result.Forced, result.ACPSessionID,
		result.ErrorCode, result.ErrorMessage); persistErr != nil {
		slog.Error("Failed to complete checkpoint rollover operation", "workspace", workspaceID,
			"session", sessionID, "operationId", operationID, "error", persistErr)
	}
}

func (s *Server) handleGetCheckpointRollover(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	operationID := strings.TrimSpace(r.PathValue("operationId"))
	if workspaceID == "" || sessionID == "" || !validExecutionProtocolID(operationID, maxRolloverOperationIDLength) {
		writeError(w, http.StatusBadRequest, "workspaceId, sessionId, and operationId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	op, err := s.store.GetCheckpointRollover(workspaceID, sessionID, operationID, s.executionRuntimeID)
	if errors.Is(err, sql.ErrNoRows) {
		writeError(w, http.StatusNotFound, "checkpoint rollover operation not found")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read checkpoint rollover operation")
		return
	}
	writeJSON(w, http.StatusOK, op)
}

func (s *Server) handleCancelAgentSession(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId and sessionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	// Look up the existing SessionHost for this session.
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	host := s.sessionHosts[hostKey]
	s.sessionHostMu.Unlock()

	if host == nil {
		writeError(w, http.StatusNotFound, "no active agent session found")
		return
	}

	// Only cancel if a prompt is actually in flight.
	if !host.IsPrompting() {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"status":  "idle",
			"message": "No prompt in flight to cancel",
		})
		return
	}

	host.CancelPromptFromControlPlane()

	slog.Info("Agent session prompt cancelled via HTTP", "workspace", workspaceID, "session", sessionID)
	s.appendNodeEvent(workspaceID, "info", "agent_session.prompt_cancelled", "Agent prompt cancelled via HTTP", map[string]interface{}{
		"sessionId": sessionID,
	})

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"status":  "cancelled",
		"message": "Prompt cancel signal sent",
	})
}

func (s *Server) handleStopAgentSession(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId and sessionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	session, err := s.agentSessions.Stop(workspaceID, sessionID)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}

	s.stopSessionHost(workspaceID, sessionID)

	// Remove persisted chat tab
	if s.store != nil {
		if err := s.store.DeleteTab(sessionID); err != nil {
			slog.Warn("Failed to delete persisted chat tab", "error", err)
		}
	}

	s.appendNodeEvent(workspaceID, "info", "agent_session.stopped", "Agent session stopped", map[string]interface{}{"sessionId": sessionID})
	writeJSON(w, http.StatusOK, session)
}

// suspendSessionHost suspends a SessionHost: stops the agent process but
// preserves the AcpSessionID for later resumption via LoadSession.
func (s *Server) suspendSessionHost(workspaceID, sessionID string) (acpSessionID string, agentType string) {
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	existing := s.sessionHosts[hostKey]
	if existing != nil {
		acpSessionID, agentType = existing.Suspend()
		delete(s.sessionHosts, hostKey)
	}
	s.sessionHostMu.Unlock()
	return acpSessionID, agentType
}

// handleAutoSuspend is called by the SessionHost's OnSuspend callback when
// auto-suspend fires. It removes the SessionHost from the map (the host has
// already stopped itself) and transitions the session to suspended status.
func (s *Server) handleAutoSuspend(workspaceID, sessionID string) {
	// Remove the SessionHost and its in-memory MCP config from the map (the host
	// has already stopped). MCP servers are intentionally NOT deleted from SQLite
	// so they can be recovered when the session resumes via getOrCreateSessionHost.
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	delete(s.sessionHosts, hostKey)
	delete(s.sessionMcpServers, hostKey)
	// Note: sessionProfileOvr is intentionally NOT deleted on suspend so that
	// overrides survive suspend/resume cycles (same rationale as MCP servers
	// in SQLite — profile overrides are re-read from the in-memory map when
	// getOrCreateSessionHost rebuilds the SessionHost on resume).
	s.sessionHostMu.Unlock()

	// Transition the in-memory session to suspended.
	session, err := s.agentSessions.Suspend(workspaceID, sessionID)
	if err != nil {
		slog.Warn("Auto-suspend: failed to transition session", "workspace", workspaceID, "session", sessionID, "error", err)
		return
	}

	slog.Info("Auto-suspend: session suspended", "workspace", workspaceID, "session", sessionID, "acpSessionId", session.AcpSessionID)
}

func (s *Server) handleSuspendAgentSession(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId and sessionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	// Suspend the SessionHost first (stops agent process, preserves AcpSessionID).
	acpSessionID, agentType := s.suspendSessionHost(workspaceID, sessionID)

	// Transition the in-memory session to suspended.
	session, err := s.agentSessions.Suspend(workspaceID, sessionID)
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}

	// Preserve AcpSessionID if the SessionHost provided one that the session
	// doesn't already have (e.g. was set during this agent's lifecycle).
	if acpSessionID != "" && session.AcpSessionID == "" {
		_ = s.agentSessions.UpdateAcpSessionID(workspaceID, sessionID, acpSessionID, agentType)
		session.AcpSessionID = acpSessionID
		session.AgentType = agentType
	}

	s.appendNodeEvent(workspaceID, "info", "agent_session.suspended", "Agent session suspended", map[string]interface{}{
		"sessionId":    sessionID,
		"acpSessionId": session.AcpSessionID,
		"agentType":    session.AgentType,
	})

	writeJSON(w, http.StatusOK, session)
}

func (s *Server) handleResumeAgentSession(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, "workspaceId and sessionId are required")
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	// Transition the in-memory session back to running.
	session, err := s.agentSessions.Resume(workspaceID, sessionID)
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}

	// Note: we do NOT create a SessionHost here. The SessionHost will be
	// created on-demand when a viewer connects via WebSocket (handleAgentWS).
	// The hydrated AcpSessionID in the session record will trigger LoadSession
	// when the SessionHost starts its agent.

	s.appendNodeEvent(workspaceID, "info", "agent_session.resumed", "Agent session resumed", map[string]interface{}{
		"sessionId":    sessionID,
		"acpSessionId": session.AcpSessionID,
		"agentType":    session.AgentType,
	})

	writeJSON(w, http.StatusOK, session)
}
