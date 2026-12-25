package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
)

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
		InternalGitURL:         strings.TrimSpace(body.InternalGitURL),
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

	if s.handleActiveWorkspaceCreateReplay(w, body) {
		return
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

// A replay observes an admitted provision without waiting behind its bootstrap.
func (s *Server) handleActiveWorkspaceCreateReplay(w http.ResponseWriter, body createWorkspaceRequest) bool {
	if !s.config.IsStandaloneMode() {
		s.workspaceMu.RLock()
		current := s.workspaces[body.WorkspaceID]
		active := current != nil && current.ProvisioningActive
		s.workspaceMu.RUnlock()
		if active {
			if err := s.requireNoWorkspaceDeletion(body.WorkspaceID); err != nil {
				writeError(w, 409, err.Error())
				return true
			}
			if s.maybeHandleDuplicateWorkspaceCreate(w, body.WorkspaceID, strings.TrimSpace(body.Repository), createWorkspaceBranch(body.Branch), strings.TrimSpace(body.DevcontainerConfigName), body.Lightweight) {
				return true
			}
		}
	}

	return false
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
