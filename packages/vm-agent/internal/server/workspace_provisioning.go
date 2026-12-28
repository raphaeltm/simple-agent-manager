package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	neturl "net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/bootstrap"
)

var prepareWorkspaceForRuntime = bootstrap.PrepareWorkspace // returns (recoveryMode bool, error)

type workspaceRuntimeMetadataResponse struct {
	WorkspaceID string `json:"workspaceId"`
	Repository  string `json:"repository"`
	Branch      string `json:"branch"`
}

func (s *Server) callbackTokenForWorkspace(workspaceID string) string {
	if token := s.workspaceCallbackToken(workspaceID); token != "" {
		return token
	}

	return s.startupTokenAsWorkspaceToken(workspaceID, tokenReaderWorkspaceCallbacks)
}

// Renewal and control-plane delivery replace runtime.CallbackToken while the
// workspace runs (workspace_callback_token_renewal.go), always under
// workspaceMu, so every read takes the lock too (rule 46). Callers must not hold
// workspaceMu.

func (s *Server) workspaceCallbackToken(workspaceID string) string {
	token, _ := s.lookupWorkspaceCallbackToken(workspaceID)
	return token
}

// lookupWorkspaceCallbackToken also reports whether the workspace exists.
func (s *Server) lookupWorkspaceCallbackToken(workspaceID string) (string, bool) {
	s.workspaceMu.RLock()
	defer s.workspaceMu.RUnlock()
	runtime, ok := s.workspaces[workspaceID]
	if !ok || runtime == nil {
		return "", false
	}
	return strings.TrimSpace(runtime.CallbackToken), true
}

// runtimeCallbackToken reads the token of a runtime the caller already holds.
func (s *Server) runtimeCallbackToken(runtime *WorkspaceRuntime) string {
	if runtime == nil {
		return ""
	}
	s.workspaceMu.RLock()
	defer s.workspaceMu.RUnlock()
	return strings.TrimSpace(runtime.CallbackToken)
}

func (s *Server) applyDetectedContainerUser(runtime *WorkspaceRuntime, detected string) {
	if runtime == nil {
		return
	}

	nextUser := strings.TrimSpace(detected)
	if nextUser == "" {
		return
	}
	if strings.TrimSpace(runtime.ContainerUser) == nextUser {
		return
	}

	runtime.ContainerUser = nextUser
}

func workspaceRuntimeRequiresGitToken(runtime *WorkspaceRuntime) bool {
	if runtime == nil {
		return false
	}
	if strings.TrimSpace(runtime.Repository) == "" && strings.TrimSpace(runtime.CloneURL) == "" {
		return false
	}

	switch strings.ToLower(strings.TrimSpace(runtime.RepoProvider)) {
	case "", "github", "gitlab", "artifacts":
		return true
	default:
		return false
	}
}

// Ordinary provisioning acquires lifecycle ownership after host readiness. A
// restore already holds this ownership for its complete filesystem lifetime.
func (s *Server) provisionWorkspaceRuntime(ctx context.Context, runtime *WorkspaceRuntime) (recovery bool, resultErr error) {
	if runtime == nil {
		return false, fmt.Errorf("workspace runtime is required")
	}
	ctx, timings := startLifecycleTimings(ctx, "system_wait")
	defer func() {
		s.finishLifecycleTimings(timings, "workspace", runtime.ID, "", s.runtimeCallbackToken(runtime), resultErr)
	}()

	if err := s.waitForSystemProvisioning(ctx); err != nil {
		return false, err
	}
	lock := s.workspaceLifecycleLock(runtime.ID)
	if err := lock.Lock(ctx); err != nil {
		return false, err
	}
	defer lock.Unlock()
	return s.provisionWorkspaceRuntimeWithLifecycleLockHeld(ctx, runtime, timings)
}

// Caller MUST hold workspaceLifecycleLock(runtime.ID) until this returns. The
// restore entry point retains that same lock through HOME/WIP and agent restore.
func (s *Server) provisionWorkspaceRuntimeWithLifecycleLockHeld(ctx context.Context, runtime *WorkspaceRuntime, timings *lifecycleTimings) (recovery bool, resultErr error) {
	if runtime == nil {
		return false, fmt.Errorf("workspace runtime is required")
	}
	if err := s.waitForSystemProvisioning(ctx); err != nil {
		return false, err
	}

	if err := s.requireNoWorkspaceDeletion(runtime.ID); err != nil {
		return false, err
	}
	if err := s.requireCurrentWorkspaceGeneration(runtime); err != nil {
		return false, err
	}

	if s.config.IsStandaloneMode() {
		nextLifecyclePhase(ctx, "workspace_prepare")
		return false, s.reprovisionStandaloneWorkspace(ctx, runtime)
	}

	if err := s.createOwnedWorkspaceRoot(runtime, runtime.WorkspaceDir); err != nil {
		return false, err
	}

	callbackToken := s.runtimeCallbackToken(runtime)
	if callbackToken == "" {
		callbackToken = s.startupTokenAsWorkspaceToken(runtime.ID, tokenReaderProvisioning)
	}

	cfg := s.workspaceBootstrapConfig(runtime, callbackToken)

	provisionCtx := ctx
	cancel := func() {}
	if s.config.BootstrapTimeout > 0 {
		provisionCtx, cancel = context.WithTimeout(ctx, s.config.BootstrapTimeout)
	}
	defer cancel()

	nextLifecyclePhase(ctx, "git_token")
	gitToken, err := s.fetchGitTokenForWorkspace(provisionCtx, runtime.ID, callbackToken)
	if err != nil {
		if workspaceRuntimeRequiresGitToken(runtime) {
			return false, fmt.Errorf("failed to fetch git token: %w", err)
		}
		slog.Warn("Proceeding without git token", "workspace", runtime.ID, "error", err)
	}

	nextLifecyclePhase(ctx, "runtime_assets")
	runtimeAssets, err := s.fetchProjectRuntimeAssetsForWorkspace(provisionCtx, runtime.ID, callbackToken, "")
	if err != nil {
		return false, fmt.Errorf("failed to fetch project runtime assets: %w", err)
	}

	// Create a per-workspace reporter for real-time boot log streaming.
	// Wire it to the workspace-specific broadcaster so WebSocket clients see logs.
	reporter := bootlog.New(s.config.ControlPlaneURL, runtime.ID)
	reporter.SetToken(callbackToken)
	reporter.SetPhaseObserver(timings.observe)
	if broadcaster := s.GetBootLogBroadcasterForWorkspace(runtime.ID); broadcaster != nil {
		reporter.SetBroadcaster(broadcaster)
	}

	nextLifecyclePhase(ctx, "workspace_prepare")
	recoveryMode, err := prepareWorkspaceForRuntime(provisionCtx, &cfg, bootstrap.ProvisionState{
		GitHubToken:            gitToken,
		GitUserName:            runtime.GitUserName,
		GitUserEmail:           runtime.GitUserEmail,
		GitHubID:               runtime.GitHubID,
		RepoProvider:           runtime.RepoProvider,
		CloneURL:               runtime.CloneURL,
		RepositoryHost:         runtime.RepositoryHost,
		InternalGitURL:         runtime.InternalGitURL,
		RepositoryPath:         runtime.RepositoryPath,
		ProjectEnvVars:         runtimeAssets.EnvVars,
		ProjectFiles:           runtimeAssets.Files,
		Lightweight:            runtime.Lightweight,
		DevcontainerConfigName: runtime.DevcontainerConfigName,
		DevcontainerCache:      s.devcontainerCache,
	}, reporter)
	if err != nil {
		// A failed ready callback leaves a provisioned workspace that the caller marks running
		// and reports again (startWorkspaceProvision), so it still needs gh.
		if isProvisionedCallbackError(err) {
			s.startGitHubCLIInstall(runtime.ID, cfg)
		}
		return false, err
	}
	s.applyDetectedContainerUser(runtime, cfg.ContainerUser)
	// Off the critical path: the workspace reports ready and the agent starts while gh installs.
	s.startGitHubCLIInstall(runtime.ID, cfg)
	return recoveryMode, nil
}

// Caller holds the workspace lifecycle lock while validating persisted ownership.
func (s *Server) requireCurrentWorkspaceGeneration(runtime *WorkspaceRuntime) error {
	if s.store == nil {
		return nil
	}
	meta, err := s.store.GetWorkspaceMetadata(runtime.ID)
	if err != nil {
		return err
	}
	if meta != nil && meta.EvictionGeneration != runtime.EvictionGeneration {
		return fmt.Errorf("workspace generation changed before provisioning")
	}
	return nil
}

// isContainerUnavailableError reports whether err means the devcontainer could not be
// resolved and a workspace recovery attempt is therefore worth making.
//
// This is a TRIGGER, not a classifier: every caller reacts by calling
// recoverWorkspaceRuntimeLocked during SessionHost start. Do not widen it to make
// another code path treat an error as expected: that changes recovery behavior. Compose a
// separate named predicate instead, as isSnapshotTeardownRaceError does.
// See .claude/rules/67-shared-predicates-that-trigger-actions.md.
func isContainerUnavailableError(err error) bool {
	if err == nil {
		return false
	}
	errMsg := strings.ToLower(strings.TrimSpace(err.Error()))
	return strings.Contains(errMsg, "devcontainer not available") ||
		strings.Contains(errMsg, "no running devcontainer found")
}

// Caller holds the workspace lifecycle lock before entering recovery.
func (s *Server) recoverWorkspaceRuntimeLocked(ctx context.Context, runtime *WorkspaceRuntime) error {
	snapshot, stateErr := s.refreshWorkspaceEvictionState(runtime)
	if stateErr != nil {
		return stateErr
	}
	if snapshot.Status == "evicted" {
		return &workspaceNotRunningError{status: "evicted"}
	}
	if !s.config.ContainerMode {
		return nil
	}
	if err := s.waitForSystemProvisioning(ctx); err != nil {
		return err
	}

	callbackToken := s.callbackTokenForWorkspace(runtime.ID)
	recoveryCtx := ctx
	cancel := func() {}
	if s.config.BootstrapTimeout > 0 {
		recoveryCtx, cancel = context.WithTimeout(ctx, s.config.BootstrapTimeout)
	}
	defer cancel()

	s.hydrateWorkspaceRuntimeForRecovery(recoveryCtx, runtime, callbackToken)

	cfg := s.workspaceBootstrapConfig(runtime, callbackToken)

	state := bootstrap.ProvisionState{}
	if cfg.Repository != "" && callbackToken != "" {
		gitToken, fetchErr := s.fetchGitTokenForWorkspace(recoveryCtx, runtime.ID, callbackToken)
		if fetchErr != nil {
			slog.Warn("Recovery proceeding without git token", "workspace", runtime.ID, "error", fetchErr)
		} else {
			state.GitHubToken = gitToken
		}
	}

	runtimeAssets, assetsErr := s.fetchProjectRuntimeAssetsForWorkspace(recoveryCtx, runtime.ID, callbackToken, "")
	if assetsErr != nil {
		return fmt.Errorf("failed to fetch project runtime assets: %w", assetsErr)
	}
	state.ProjectEnvVars = runtimeAssets.EnvVars
	state.ProjectFiles = runtimeAssets.Files
	state.Lightweight = runtime.Lightweight
	state.DevcontainerConfigName = runtime.DevcontainerConfigName
	state.DevcontainerCache = s.devcontainerCache
	state.RepoProvider = runtime.RepoProvider
	state.CloneURL = runtime.CloneURL
	state.RepositoryHost = runtime.RepositoryHost
	state.InternalGitURL = runtime.InternalGitURL
	state.RepositoryPath = runtime.RepositoryPath

	_, err := prepareWorkspaceForRuntime(recoveryCtx, &cfg, state, nil)
	if err != nil {
		if isProvisionedCallbackError(err) {
			s.startGitHubCLIInstall(runtime.ID, cfg)
		}
		return err
	}
	s.applyDetectedContainerUser(runtime, cfg.ContainerUser)
	// A recovered container may be a new one without gh.
	s.startGitHubCLIInstall(runtime.ID, cfg)
	return nil
}

func (s *Server) hydrateWorkspaceRuntimeForRecovery(
	ctx context.Context,
	runtime *WorkspaceRuntime,
	callbackToken string,
) {
	if runtime == nil {
		return
	}

	if strings.TrimSpace(runtime.Repository) == "" || strings.TrimSpace(runtime.Branch) == "" {
		metadata, err := s.fetchWorkspaceRuntimeMetadata(ctx, runtime.ID, callbackToken)
		if err != nil {
			slog.Warn("Unable to hydrate runtime metadata from control plane", "workspace", runtime.ID, "error", err)
		} else if metadata != nil {
			if strings.TrimSpace(runtime.Repository) == "" && strings.TrimSpace(metadata.Repository) != "" {
				runtime.Repository = strings.TrimSpace(metadata.Repository)
			}
			if strings.TrimSpace(runtime.Branch) == "" && strings.TrimSpace(metadata.Branch) != "" {
				runtime.Branch = strings.TrimSpace(metadata.Branch)
			}
		}
	}

	s.adoptLegacyWorkspaceLayout(runtime)
}

func (s *Server) fetchWorkspaceRuntimeMetadata(
	ctx context.Context,
	workspaceID string,
	callbackToken string,
) (*workspaceRuntimeMetadataResponse, error) {
	targetWorkspaceID := strings.TrimSpace(workspaceID)
	if targetWorkspaceID == "" {
		return nil, fmt.Errorf("workspace id is required for runtime metadata request")
	}

	effectiveToken := strings.TrimSpace(callbackToken)
	if effectiveToken == "" {
		effectiveToken = s.callbackTokenForWorkspace(targetWorkspaceID)
	}
	if effectiveToken == "" {
		return nil, fmt.Errorf("callback token is required for runtime metadata request")
	}

	endpoint := fmt.Sprintf(
		"%s/api/workspaces/%s/runtime",
		strings.TrimRight(s.config.ControlPlaneURL, "/"),
		neturl.PathEscape(targetWorkspaceID),
	)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, fmt.Errorf("failed to build runtime metadata request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+effectiveToken)

	res, err := s.controlPlaneHTTPClient(0).Do(req)
	if err != nil {
		return nil, fmt.Errorf("runtime metadata request failed: %w", err)
	}
	defer res.Body.Close()

	body, err := io.ReadAll(io.LimitReader(res.Body, 8*1024))
	if err != nil {
		return nil, fmt.Errorf("runtime metadata: read response body: %w", err)
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, fmt.Errorf("runtime metadata endpoint returned HTTP %d: %s", res.StatusCode, strings.TrimSpace(string(body)))
	}

	var payload workspaceRuntimeMetadataResponse
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, fmt.Errorf("failed to decode runtime metadata response: %w", err)
	}
	return &payload, nil
}

func (s *Server) adoptLegacyWorkspaceLayout(runtime *WorkspaceRuntime) bool {
	if runtime == nil {
		return false
	}

	legacyDir := legacyWorkspaceDir(s.config.WorkspaceDir, runtime.Repository)
	if legacyDir == "" {
		return false
	}

	baseDir := strings.TrimSpace(s.config.WorkspaceDir)
	if baseDir == "" {
		baseDir = "/workspace"
	}
	cleanBaseDir := filepath.Clean(baseDir)
	cleanLegacyDir := filepath.Clean(legacyDir)

	currentDir := strings.TrimSpace(runtime.WorkspaceDir)
	cleanCurrentDir := ""
	if currentDir != "" {
		cleanCurrentDir = filepath.Clean(currentDir)
	}

	// Preserve explicitly configured existing workspace directories. Only adopt
	// legacy repo layouts when the current runtime path is missing or still on
	// the generic base directory.
	if cleanCurrentDir != "" && cleanCurrentDir != cleanLegacyDir {
		if _, err := os.Stat(cleanCurrentDir); err == nil && cleanCurrentDir != cleanBaseDir {
			return false
		}
	}

	if _, err := os.Stat(legacyDir); err != nil {
		return false
	}

	nextContainerWorkDir := deriveContainerWorkDirForRepo(legacyDir, runtime.Repository)
	if cleanCurrentDir == cleanLegacyDir &&
		strings.TrimSpace(runtime.ContainerLabelValue) == legacyDir &&
		strings.TrimSpace(runtime.ContainerWorkDir) == nextContainerWorkDir {
		return false
	}

	slog.Info("Adopting legacy workspace layout", "workspace", runtime.ID, "legacyDir", legacyDir)
	runtime.WorkspaceDir = legacyDir
	runtime.ContainerLabelValue = legacyDir
	runtime.ContainerWorkDir = nextContainerWorkDir
	return true
}

func legacyWorkspaceDir(baseDir, repository string) string {
	trimmedBase := strings.TrimSpace(baseDir)
	if trimmedBase == "" {
		trimmedBase = "/workspace"
	}

	repoDir := repositoryDirName(repository)
	if repoDir == "" {
		return ""
	}

	return filepath.Join(trimmedBase, repoDir)
}

func repositoryDirName(repository string) string {
	repo := strings.TrimSpace(repository)
	if repo == "" {
		return ""
	}

	if strings.Contains(repo, "://") {
		if parsed, err := neturl.Parse(repo); err == nil {
			repo = parsed.Path
		}
	}

	repo = strings.Trim(repo, "/")
	if repo == "" {
		return ""
	}

	parts := strings.Split(repo, "/")
	name := strings.TrimSpace(strings.TrimSuffix(parts[len(parts)-1], ".git"))
	if name == "" {
		return ""
	}

	var b strings.Builder
	b.Grow(len(name))
	for _, r := range name {
		switch {
		case r >= 'a' && r <= 'z':
			b.WriteRune(r)
		case r >= 'A' && r <= 'Z':
			b.WriteRune(r)
		case r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == '-' || r == '_' || r == '.':
			b.WriteRune(r)
		default:
			b.WriteRune('-')
		}
	}

	return strings.Trim(b.String(), "-")
}
