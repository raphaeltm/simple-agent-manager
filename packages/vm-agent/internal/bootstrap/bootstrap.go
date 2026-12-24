// Package bootstrap handles VM startup credential bootstrap and workspace setup.
package bootstrap

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/cache"
	"github.com/workspace/vm-agent/internal/callbackretry"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/container"
	"github.com/workspace/vm-agent/internal/gitrepo"
)

const (
	gitBinaryPath = "/usr/bin/git"
	maxBackoff    = 30 * time.Second

	// volumePrefix is prepended to workspace IDs to form Docker named volume names.
	volumePrefix = "sam-ws-"

	buildErrorLogFilename = ".devcontainer-build-error.log"
	devcontainerDirname   = ".devcontainer"
	devcontainerFilename  = "devcontainer.json"

	workspaceReadyStatusRunning  = "running"
	workspaceReadyStatusRecovery = "recovery"

	gitConfigMaxAttempts        = 5
	gitConfigPostCleanupRetries = 3
	gitConfigSettleDelay        = 100 * time.Millisecond

	// Safety limits for user-supplied git identity values (RFC 5321 email max
	// is 254; 512 is generous for display names).
	gitConfigMaxNameLen  = 512
	gitConfigMaxEmailLen = 254
)

var projectEnvKeyPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// CallbackError wraps an error that occurred during the workspace-ready callback,
// NOT during actual provisioning. The workspace is functional but the control plane
// was not notified. Callers should transition the workspace to the ready state and
// retry the callback when connectivity is restored.
type CallbackError struct {
	Err    error
	Status string // "running" or "recovery"
}

func (e *CallbackError) Error() string {
	return fmt.Sprintf("workspace ready (status=%s) but callback failed: %s", e.Status, e.Err)
}

func (e *CallbackError) Unwrap() error {
	return e.Err
}

// VolumeNameForWorkspace returns the Docker named volume name for a workspace.
// Exported so that workspace deletion can also remove the volume.
// The workspace ID is sanitized to prevent path-traversal attacks.
func VolumeNameForWorkspace(workspaceID string) string {
	return volumePrefix + sanitizeWorkspaceID(workspaceID)
}

type bootstrapResponse struct {
	WorkspaceID     string  `json:"workspaceId"`
	CallbackToken   string  `json:"callbackToken"`
	GitHubToken     *string `json:"githubToken"`
	GitUserName     *string `json:"gitUserName"`
	GitUserEmail    *string `json:"gitUserEmail"`
	GitHubID        *string `json:"githubId"`
	ControlPlaneURL string  `json:"controlPlaneUrl"`
}

type bootstrapState struct {
	WorkspaceID   string `json:"workspaceId"`
	CallbackToken string `json:"callbackToken"`
	GitHubToken   string `json:"githubToken,omitempty"`
	GitUserName   string `json:"gitUserName,omitempty"`
	GitUserEmail  string `json:"gitUserEmail,omitempty"`
	GitHubID      string `json:"githubId,omitempty"`
}

type ProjectRuntimeEnvVar struct {
	Key      string
	Value    string
	IsSecret bool
}

type ProjectRuntimeFile struct {
	Path     string
	Content  string
	IsSecret bool
}

// ProvisionState carries optional credential and git identity data used when
// preparing a workspace environment outside the bootstrap-token flow.
type ProvisionState struct {
	GitHubToken            string
	GitUserName            string
	GitUserEmail           string
	GitHubID               string
	RepoProvider           string
	CloneURL               string
	RepositoryHost         string
	InternalGitURL         string
	RepositoryPath         string
	ProjectEnvVars         []ProjectRuntimeEnvVar
	ProjectFiles           []ProjectRuntimeFile
	Lightweight            bool   // Skip devcontainer build, use fallback image for faster startup
	DevcontainerConfigName string // Named devcontainer config (subdirectory under .devcontainer/)
}

// Run redeems bootstrap credentials (if configured), prepares the workspace, and signals ready.
// The reporter is used to send structured boot log entries to the control plane for UI display.
// It is safe to pass a nil reporter.
func Run(ctx context.Context, cfg *config.Config, reporter *bootlog.Reporter) error {
	if cfg.BootstrapToken == "" {
		return nil
	}

	state, err := loadState(cfg.BootstrapStatePath)
	if err != nil {
		return fmt.Errorf("failed to load bootstrap state: %w", err)
	}

	if state != nil {
		if state.WorkspaceID != cfg.WorkspaceID {
			return fmt.Errorf("bootstrap state workspace mismatch: expected %s, found %s", cfg.WorkspaceID, state.WorkspaceID)
		}
		slog.Info("Using cached bootstrap state", "path", cfg.BootstrapStatePath)
		cfg.CallbackToken = state.CallbackToken
		reporter.SetToken(state.CallbackToken)
	} else {
		reporter.Log("bootstrap_redeem", "started", "Redeeming bootstrap credentials")
		state, err = redeemBootstrapTokenWithRetry(ctx, cfg)
		if err != nil {
			return err
		}
		cfg.CallbackToken = state.CallbackToken
		reporter.SetToken(state.CallbackToken)
		reporter.Log("bootstrap_redeem", "completed", "Bootstrap credentials redeemed")
		if err := saveState(cfg.BootstrapStatePath, state); err != nil {
			return fmt.Errorf("failed to persist bootstrap state: %w", err)
		}
	}

	if cfg.CallbackToken == "" {
		return errors.New("callback token is missing after bootstrap")
	}

	// Create a named Docker volume for container-mode workspaces.
	// The volume replaces the host bind-mount, eliminating permission issues.
	volumeName := ""
	if cfg.ContainerMode {
		reporter.Log("volume_create", "started", "Creating workspace volume")
		var volErr error
		volumeName, volErr = ensureVolumeReady(ctx, cfg.WorkspaceID, cfg)
		if volErr != nil {
			reporter.Log("volume_create", "failed", "Volume creation failed", volErr.Error())
			return volErr
		}
		reporter.Log("volume_create", "completed", "Workspace volume ready")
	}

	reporter.Log("git_clone", "started", "Cloning repository")
	if err := ensureRepositoryReady(ctx, cfg, state, volumeName); err != nil {
		reporter.Log("git_clone", "failed", "Repository clone failed", err.Error())
		return err
	}
	reporter.Log("git_clone", "completed", "Repository cloned")

	// Pre-generate credential helper on the VM host so it can be bind-mounted
	// into the container. This makes git authentication available during
	// devcontainer lifecycle hooks (postCreateCommand, postStartCommand, etc.).
	credHelperHostPath, _, credHelperMinted, credErr := writeCredentialHelperToHost(cfg)
	if credErr != nil {
		slog.Warn("Failed to write credential helper to host (non-fatal)", "error", credErr)
		reporter.Log("git_credential_helper", "failed", "Credential helper setup failed — git auth may be unavailable in lifecycle hooks", credErr.Error())
	}
	bootstrapSucceeded := false
	if credHelperHostPath != "" {
		defer func() {
			// Clean up the host-side file if bootstrap fails; on success the
			// file stays for the lifetime of the workspace and is removed in
			// handleDeleteWorkspace via RemoveCredentialHelperFromHost.
			if !bootstrapSucceeded {
				cleanupCredentialHelperAfterFailedPrepare(cfg, credHelperMinted)
			}
		}()
	}

	reporter.Log("devcontainer_wait", "started", "Waiting for devcontainer CLI")
	reporter.Log("devcontainer_up", "started", "Building devcontainer")
	// DevcontainerConfigName is not available in the bootstrap-token path because
	// bootstrapState (from redeemBootstrapToken) does not carry it. Named
	// devcontainer configs are only supported via the control-plane POST /workspaces
	// flow (PrepareWorkspace), which threads state.DevcontainerConfigName directly.
	// The bootstrap-token path does not support caching (no DevcontainerConfigName,
	// limited token context). Pass empty cacheRef to disable.
	usedFallback, err := ensureDevcontainerReady(ctx, cfg, volumeName, credHelperHostPath, "", "")
	if err != nil {
		reporter.Log("devcontainer_up", "failed", "Devcontainer build failed", err.Error())
		return err
	}
	if usedFallback {
		reporter.Log("devcontainer_up", "completed", "Devcontainer ready (fallback to default image)")
	} else {
		reporter.Log("devcontainer_up", "completed", "Devcontainer ready")
	}

	// Inject apt retry config (all providers) and mirror config (provider-specific) before package installs.
	// Non-fatal: if injection fails, apt will use default settings.
	if containerID, findErr := findDevcontainerID(ctx, cfg); findErr == nil {
		injectAptRetryConfig(ctx, containerID)
		injectAptMirrorConfig(ctx, cfg, containerID)
	} else {
		slog.Debug("Could not find devcontainer for apt config injection (non-fatal)", "error", findErr)
	}

	// Ensure gh CLI is available (install if missing from custom devcontainers).
	// Non-fatal: workspace still works without gh, just can't create PRs.
	reporter.Log("gh_cli", "started", "Checking GitHub CLI availability")
	if err := ensureGitHubCLI(ctx, cfg); err != nil {
		reporter.Log("gh_cli", "failed", "GitHub CLI install failed (non-fatal)", err.Error())
		slog.Warn("GitHub CLI install failed (non-fatal)", "error", err)
	} else {
		reporter.Log("gh_cli", "completed", "GitHub CLI available")
	}

	reporter.Log("git_creds", "started", "Configuring git credentials")
	if err := ensureGitCredentialHelper(ctx, cfg); err != nil {
		reporter.Log("git_creds", "failed", "Git credential setup failed", err.Error())
		return err
	}
	reporter.Log("git_creds", "completed", "Git credentials configured")

	reporter.Log("git_identity", "started", "Configuring git identity")
	if err := ensureGitIdentity(ctx, cfg, state); err != nil {
		reporter.Log("git_identity", "failed", "Git identity setup failed", err.Error())
		return err
	}
	reporter.Log("git_identity", "completed", "Git identity configured")

	reporter.Log("sam_env", "started", "Configuring SAM environment")
	if err := ensureSAMEnvironment(ctx, cfg, state.GitHubToken); err != nil {
		reporter.Log("sam_env", "failed", "SAM environment setup failed", err.Error())
		slog.Warn("SAM environment setup failed (non-fatal)", "error", err)
	} else {
		reporter.Log("sam_env", "completed", "SAM environment configured")
	}

	readyStatus := workspaceReadyStatusRunning
	if recovery, recoveryErr := hasBuildErrorMarker(cfg); recoveryErr != nil {
		slog.Warn("Failed to inspect build error marker", "workspaceID", cfg.WorkspaceID, "error", recoveryErr)
	} else if recovery {
		readyStatus = workspaceReadyStatusRecovery
	}
	if usedFallback {
		readyStatus = workspaceReadyStatusRecovery
	}

	// The container is fully provisioned at this point. Mark the credential
	// helper as persistent so it is NOT cleaned up by the deferred function,
	// even if the markWorkspaceReady callback fails (CallbackError). A
	// CallbackError means the workspace is running but the control plane was
	// not notified — the credential file must persist for the running container.
	bootstrapSucceeded = true

	reporter.Log("workspace_ready", "started", "Marking workspace ready")
	if err := markWorkspaceReady(ctx, cfg, readyStatus, ""); err != nil {
		reporter.Log("workspace_ready", "failed", "Failed to mark workspace ready", err.Error())
		return &CallbackError{Err: err, Status: readyStatus}
	}
	reporter.Log("workspace_ready", "completed", "Workspace is ready")

	return nil
}

// PrepareWorkspace provisions a workspace repository/devcontainer and configures
// git credentials/identity using the provided state. This is used by node-mode
// workspace creation where workspaces are prepared on demand rather than at VM boot.
// Returns (isRecoveryMode, error) where isRecoveryMode is true when provisioning
// left a devcontainer build error marker and the workspace should be reported as
// recovery mode instead of running.
//
// The reporter is used to send structured boot log entries for real-time UI display.
// It is safe to pass a nil reporter.
func PrepareWorkspace(ctx context.Context, cfg *config.Config, state ProvisionState, reporter *bootlog.Reporter) (bool, error) {
	if cfg == nil {
		return false, errors.New("config is required")
	}

	bootstrap := &bootstrapState{
		WorkspaceID:   cfg.WorkspaceID,
		CallbackToken: cfg.CallbackToken,
		GitHubToken:   strings.TrimSpace(state.GitHubToken),
		GitUserName:   strings.TrimSpace(state.GitUserName),
		GitUserEmail:  strings.TrimSpace(state.GitUserEmail),
		GitHubID:      strings.TrimSpace(state.GitHubID),
	}
	cfg.RepoProvider = strings.TrimSpace(state.RepoProvider)
	cfg.CloneURL = strings.TrimSpace(state.CloneURL)
	cfg.RepositoryHost = strings.TrimSpace(state.RepositoryHost)
	cfg.InternalGitURL = strings.TrimSpace(state.InternalGitURL)
	cfg.RepositoryPath = strings.TrimSpace(state.RepositoryPath)

	// Create a named Docker volume for container-mode workspaces.
	volumeName := ""
	if cfg.ContainerMode {
		reporter.Log("volume_create", "started", "Creating workspace volume")
		var volErr error
		volumeName, volErr = ensureVolumeReady(ctx, cfg.WorkspaceID, cfg)
		if volErr != nil {
			reporter.Log("volume_create", "failed", "Volume creation failed", volErr.Error())
			return false, volErr
		}
		reporter.Log("volume_create", "completed", "Workspace volume ready")
	}

	reporter.Log("git_clone", "started", "Cloning repository")
	if err := ensureRepositoryReady(ctx, cfg, bootstrap, volumeName); err != nil {
		reporter.Log("git_clone", "failed", "Repository clone failed", err.Error())
		return false, err
	}
	reporter.Log("git_clone", "completed", "Repository cloned")

	repoHasDevcontainerConfig := hasDevcontainerConfig(cfg.WorkspaceDir)
	effectiveWorkspaceProfile := ""
	if state.Lightweight || (state.DevcontainerConfigName == "" && !repoHasDevcontainerConfig) {
		effectiveWorkspaceProfile = "lightweight"
	}

	// Pre-generate credential helper on the VM host so it can be bind-mounted
	// into the container during devcontainer lifecycle hooks.
	credHelperHostPath, _, credHelperMinted, credErr := writeCredentialHelperToHost(cfg)
	if credErr != nil {
		slog.Warn("Failed to write credential helper to host (non-fatal)", "error", credErr)
		reporter.Log("git_credential_helper", "failed", "Credential helper setup failed — git auth may be unavailable in lifecycle hooks", credErr.Error())
	}
	prepareSucceeded := false
	if credHelperHostPath != "" {
		defer func() {
			if !prepareSucceeded {
				cleanupCredentialHelperAfterFailedPrepare(cfg, credHelperMinted)
			}
		}()
	}

	// Resolve devcontainer cache ref (best-effort, only for non-lightweight workspaces).
	cacheRef := ""
	if cfg.DevcontainerCacheEnabled && !state.Lightweight && repoHasDevcontainerConfig {
		reporter.Log("devcontainer_cache", "started", "Preparing devcontainer cache")
		var cacheErr error
		cacheRef, cacheErr = prepareDevcontainerCache(ctx, cfg, bootstrap.GitHubToken, state.DevcontainerConfigName)
		if cacheErr != nil {
			reporter.Log("devcontainer_cache", "failed", "Devcontainer cache preparation failed")
			slog.Warn("Cache registry login failed (caching disabled for this build)", "registry", cfg.DevcontainerCacheRegistry, "error", cacheErr)
			cacheRef = ""
		} else {
			reporter.Log("devcontainer_cache", "completed", "Devcontainer cache prepared")
		}
	}

	var usedFallback bool
	var recoveryMode bool
	if state.Lightweight {
		// Lightweight profile: skip devcontainer build entirely, use fallback image.
		// This saves 30-120 seconds by avoiding the project's .devcontainer build.
		reporter.Log("devcontainer_up", "started", "Starting lightweight container (skipping devcontainer build)")
		slog.Info("Lightweight mode: forcing fallback image, skipping devcontainer build", "workspaceID", cfg.WorkspaceID)
		var fallbackErr error
		usedFallback, fallbackErr = ensureDevcontainerFallback(ctx, cfg, volumeName, credHelperHostPath)
		if fallbackErr != nil {
			reporter.Log("devcontainer_up", "failed", "Lightweight container startup failed", fallbackErr.Error())
			return false, fallbackErr
		}
		reporter.Log("devcontainer_up", "completed", "Lightweight container ready")
	} else {
		reporter.Log("devcontainer_up", "started", "Building devcontainer")
		var devErr error
		usedFallback, devErr = ensureDevcontainerReady(ctx, cfg, volumeName, credHelperHostPath, state.DevcontainerConfigName, cacheRef)
		if devErr != nil {
			reporter.Log("devcontainer_up", "failed", "Devcontainer build failed", devErr.Error())
			return false, devErr
		}
		if usedFallback {
			reporter.Log("devcontainer_up", "completed", "Devcontainer ready (fallback to default image)")
		} else {
			reporter.Log("devcontainer_up", "completed", "Devcontainer ready")
		}

		recoveryMode = usedFallback
		if markerFound, markerErr := hasBuildErrorMarker(cfg); markerErr != nil {
			slog.Warn("Failed to inspect build error marker", "workspaceID", cfg.WorkspaceID, "error", markerErr)
		} else if markerFound {
			recoveryMode = true
		}
	}

	// Inject apt retry config (all providers) and mirror config (provider-specific) before package installs.
	// Non-fatal: if injection fails, apt will use default settings.
	if containerID, findErr := findDevcontainerID(ctx, cfg); findErr == nil {
		injectAptRetryConfig(ctx, containerID)
		injectAptMirrorConfig(ctx, cfg, containerID)
	} else {
		slog.Debug("Could not find devcontainer for apt config injection (non-fatal)", "error", findErr)
	}

	// Ensure gh CLI is available (install if missing from custom devcontainers).
	reporter.Log("gh_cli", "started", "Checking GitHub CLI availability")
	if err := ensureGitHubCLI(ctx, cfg); err != nil {
		reporter.Log("gh_cli", "failed", "GitHub CLI install failed (non-fatal)", err.Error())
		slog.Warn("GitHub CLI install failed (non-fatal)", "error", err)
	} else {
		reporter.Log("gh_cli", "completed", "GitHub CLI available")
	}

	reporter.Log("git_creds", "started", "Configuring git credentials")
	if err := ensureGitCredentialHelper(ctx, cfg); err != nil {
		reporter.Log("git_creds", "failed", "Git credential setup failed", err.Error())
		return recoveryMode, err
	}
	reporter.Log("git_creds", "completed", "Git credentials configured")

	reporter.Log("git_identity", "started", "Configuring git identity")
	if err := ensureGitIdentity(ctx, cfg, bootstrap); err != nil {
		reporter.Log("git_identity", "failed", "Git identity setup failed", err.Error())
		return recoveryMode, err
	}
	reporter.Log("git_identity", "completed", "Git identity configured")

	reporter.Log("sam_env", "started", "Configuring SAM environment")
	if err := ensureSAMEnvironment(ctx, cfg, bootstrap.GitHubToken); err != nil {
		reporter.Log("sam_env", "failed", "SAM environment setup failed", err.Error())
		slog.Warn("SAM environment setup failed (non-fatal)", "error", err)
	} else {
		reporter.Log("sam_env", "completed", "SAM environment configured")
	}

	if err := ensureProjectRuntimeAssets(ctx, cfg, state.ProjectEnvVars, state.ProjectFiles); err != nil {
		return recoveryMode, err
	}

	// Container is fully provisioned — keep the credential helper file even if
	// markWorkspaceReady fails (CallbackError means workspace is running).
	prepareSucceeded = true

	reporter.Log("workspace_ready", "started", "Marking workspace ready")
	readyStatus := workspaceReadyStatusRunning
	if recoveryMode {
		readyStatus = workspaceReadyStatusRecovery
	}
	if err := markWorkspaceReady(ctx, cfg, readyStatus, effectiveWorkspaceProfile); err != nil {
		reporter.Log("workspace_ready", "failed", "Failed to mark workspace ready", err.Error())
		// Workspace is fully provisioned — only the callback to the control plane
		// failed. Return a CallbackError so the caller can distinguish this from
		// a real provisioning failure and retry the callback later.
		return recoveryMode, &CallbackError{Err: err, Status: readyStatus}
	}
	reporter.Log("workspace_ready", "completed", "Workspace is ready")

	return recoveryMode, nil
}

func prepareDevcontainerCache(ctx context.Context, cfg *config.Config, githubToken, devcontainerConfigName string) (string, error) {
	if cfg.DevcontainerCacheRef != "" {
		if cfg.DevcontainerCachePassword == "" {
			return "", fmt.Errorf("cache password is required when DEVCONTAINER_CACHE_REF is set")
		}
		if err := cache.DockerLogin(ctx, cfg.DevcontainerCacheRegistry, cfg.DevcontainerCacheUsername, cfg.DevcontainerCachePassword); err != nil {
			return "", err
		}
		return cfg.DevcontainerCacheRef, nil
	}

	githubToken = strings.TrimSpace(githubToken)
	if githubToken == "" {
		return "", nil
	}
	owner, repo, ok := cache.ParseGitHubRepo(cfg.Repository)
	if !ok {
		slog.Info("Devcontainer caching disabled: not a GitHub repository", "repository", cfg.Repository)
		return "", nil
	}

	cacheRef := cache.CacheRef(cfg.DevcontainerCacheRegistry, owner, repo, devcontainerConfigName)
	if err := cache.DockerLogin(ctx, cfg.DevcontainerCacheRegistry, "x-access-token", githubToken); err != nil {
		return "", err
	}
	return cacheRef, nil
}

// ensureVolumeReady creates a Docker named volume for the workspace if it doesn't
// already exist. The volume persists across container rebuilds and is deleted when
// the workspace is deleted.
func ensureVolumeReady(ctx context.Context, workspaceID string, configs ...*config.Config) (string, error) {
	volumeName := VolumeNameForWorkspace(workspaceID)

	// docker volume create is idempotent — returns the volume name if it already exists.
	args := []string{"volume", "create"}
	if len(configs) > 0 && configs[0] != nil {
		cfg := configs[0]
		if cfg.NodeID != "" && cfg.NodeUserID != "" && cfg.NodeRuntimeIncarnationID != "" {
			for _, label := range []string{"sam.workspace.id=" + workspaceID, "sam.node.id=" + cfg.NodeID, "sam.node.incarnation=" + cfg.NodeRuntimeIncarnationID, "sam.owner.id=" + cfg.NodeUserID} {
				args = append(args, "--label", label)
			}
		}
	}
	// Docker does not update labels on an existing volume: unknown legacy volumes
	// remain unowned and deletion refuses them rather than retroactively adopting.
	args = append(args, volumeName)
	cmd := exec.CommandContext(ctx, "docker", args...)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("failed to create Docker volume %s: %w: %s", volumeName, err, strings.TrimSpace(string(output)))
	}

	slog.Info("Docker volume ready", "volumeName", volumeName)
	return volumeName, nil
}

// RemoveVolume removes the Docker named volume for a workspace. It is safe to call
// even if the volume doesn't exist. Exported for use by workspace deletion.
func RemoveVolume(ctx context.Context, workspaceID string) error {
	volumeName := VolumeNameForWorkspace(workspaceID)
	cmd := exec.CommandContext(ctx, "docker", "volume", "rm", "-f", volumeName)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("failed to remove Docker volume %s: %w: %s", volumeName, err, strings.TrimSpace(string(output)))
	}
	slog.Info("Docker volume removed", "volumeName", volumeName)
	return nil
}

func buildErrorLogPath(workspaceDir string) string {
	return filepath.Join(workspaceDir, buildErrorLogFilename)
}

func hasBuildErrorMarker(cfg *config.Config) (bool, error) {
	errorLogPath := buildErrorLogPath(cfg.WorkspaceDir)
	if _, err := os.Stat(errorLogPath); err == nil {
		return true, nil
	} else if !os.IsNotExist(err) {
		return false, fmt.Errorf("failed to stat build error marker %s: %w", errorLogPath, err)
	}
	return false, nil
}

func writeBuildErrorToHost(workspaceDir string, output []byte) error {
	errorLogPath := buildErrorLogPath(workspaceDir)
	if err := os.WriteFile(errorLogPath, output, 0o644); err != nil {
		return fmt.Errorf("failed to write devcontainer build error log to %s: %w", errorLogPath, err)
	}
	return nil
}

// writeBuildErrorToVolume writes the devcontainer build error log into the Docker
// volume so it is visible from inside the fallback container. The host workspace
// directory is not mounted into the fallback container, so errors written there
// are invisible to users.
func writeBuildErrorToVolume(ctx context.Context, volumeName string, output []byte) error {
	cmd := exec.CommandContext(ctx, "docker", "run", "--rm",
		"-v", volumeName+":/workspaces",
		"-i", "alpine:latest",
		"sh", "-c", "cat > /workspaces/"+buildErrorLogFilename,
	)
	cmd.Stdin = bytes.NewReader(output)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to write devcontainer build error log to volume %s: %w: %s", volumeName, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func persistBuildErrorArtifacts(ctx context.Context, cfg *config.Config, volumeName string, output []byte) error {
	if err := writeBuildErrorToHost(cfg.WorkspaceDir, output); err != nil {
		return err
	}
	if volumeName != "" {
		if err := writeBuildErrorToVolume(ctx, volumeName, output); err != nil {
			return err
		}
	}
	return nil
}

func clearBuildErrorArtifacts(ctx context.Context, cfg *config.Config, volumeName string) {
	errorLogPath := buildErrorLogPath(cfg.WorkspaceDir)
	if err := os.Remove(errorLogPath); err != nil && !os.IsNotExist(err) {
		slog.Warn("Failed to remove build error marker", "path", errorLogPath, "error", err)
	}

	if volumeName == "" {
		return
	}

	cmd := exec.CommandContext(ctx, "docker", "run", "--rm",
		"-v", volumeName+":/workspaces",
		"alpine:latest",
		"rm", "-f", "/workspaces/"+buildErrorLogFilename,
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		slog.Warn("Failed to remove build error marker from volume", "volumeName", volumeName, "error", err, "output", strings.TrimSpace(string(out)))
	}
}

func ensureVolumeWritable(ctx context.Context, volumeName string) error {
	if strings.TrimSpace(volumeName) == "" {
		return nil
	}

	cmd := exec.CommandContext(
		ctx,
		"docker",
		"run",
		"--rm",
		"-v", volumeName+":/workspaces",
		"alpine:latest",
		"sh", "-c", "mkdir -p /workspaces/.private && chmod -R a+rwX /workspaces",
	)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("failed to chmod workspace volume %s: %w: %s", volumeName, err, strings.TrimSpace(string(output)))
	}
	slog.Info("Adjusted permissions in volume", "volumeName", volumeName)
	return nil
}

// populateVolumeFromHost copies the host-cloned repository into a Docker named
// volume using a lightweight throwaway container. The host clone is needed for
// devcontainer CLI config discovery (it reads .devcontainer/ from the host), while
// the volume copy is what the container actually uses at runtime.
func populateVolumeFromHost(ctx context.Context, hostPath, volumeName, repoDirName string) error {
	targetPath := "/workspaces/" + repoDirName

	// Check if the volume already has the repo (idempotent).
	checkArgs := []string{
		"run", "--rm",
		"-v", volumeName + ":/workspaces",
		"alpine:latest",
		"test", "-d", targetPath + "/.git",
	}
	checkCmd := exec.CommandContext(ctx, "docker", checkArgs...)
	if err := checkCmd.Run(); err == nil {
		slog.Info("Volume already has repository, skipping populate", "volumeName", volumeName, "targetPath", targetPath)
		return ensureVolumeWritable(ctx, volumeName)
	}

	// Copy the host clone into the volume. Bind-mount the host path read-only
	// and the volume read-write, then use cp to transfer.
	copyArgs := []string{
		"run", "--rm",
		"-v", hostPath + ":/src:ro",
		"-v", volumeName + ":/workspaces",
		"alpine:latest",
		"sh", "-c", fmt.Sprintf("cp -a /src %s", targetPath),
	}
	slog.Info("Populating volume from host clone", "volumeName", volumeName, "targetPath", targetPath, "hostPath", hostPath)
	cmd := exec.CommandContext(ctx, "docker", copyArgs...)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("failed to populate volume from host clone: %w: %s", err, strings.TrimSpace(string(output)))
	}

	if err := ensureVolumeWritable(ctx, volumeName); err != nil {
		return err
	}

	slog.Info("Volume populated", "volumeName", volumeName, "targetPath", targetPath)
	return nil
}

func redeemBootstrapTokenWithRetry(ctx context.Context, cfg *config.Config) (*bootstrapState, error) {
	deadline := time.Now().Add(cfg.BootstrapMaxWait)
	backoff := 1 * time.Second
	var lastErr error

	for {
		state, retryable, err := redeemBootstrapToken(ctx, cfg)
		if err == nil {
			slog.Info("Bootstrap token redeemed successfully", "workspaceID", cfg.WorkspaceID)
			return state, nil
		}

		lastErr = err
		if !retryable {
			return nil, fmt.Errorf("bootstrap redemption failed (non-retryable): %w", err)
		}

		if time.Now().After(deadline) {
			return nil, fmt.Errorf("bootstrap redemption timed out after %s: %w", cfg.BootstrapMaxWait, lastErr)
		}

		wait := backoff
		if wait > maxBackoff {
			wait = maxBackoff
		}
		remaining := time.Until(deadline)
		if wait > remaining {
			wait = remaining
		}

		slog.Warn("Bootstrap redemption failed, retrying", "retryIn", wait, "error", err)

		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(wait):
		}

		backoff *= 2
	}
}

func redeemBootstrapToken(ctx context.Context, cfg *config.Config) (*bootstrapState, bool, error) {
	endpoint := fmt.Sprintf("%s/api/bootstrap/%s", strings.TrimRight(cfg.ControlPlaneURL, "/"), cfg.BootstrapToken)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		return nil, true, err
	}

	client := config.NewControlPlaneClient(cfg.HTTPCallbackTimeout)
	res, err := client.Do(req)
	if err != nil {
		return nil, true, err
	}
	defer res.Body.Close()

	body, err := io.ReadAll(io.LimitReader(res.Body, 8*1024))
	if err != nil {
		return nil, true, fmt.Errorf("bootstrap: read response body: %w", err)
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		retryable := res.StatusCode >= 500 || res.StatusCode == http.StatusTooManyRequests
		if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden || res.StatusCode == http.StatusNotFound {
			retryable = false
		}
		return nil, retryable, fmt.Errorf("bootstrap endpoint returned HTTP %d: %s", res.StatusCode, strings.TrimSpace(string(body)))
	}

	var payload bootstrapResponse
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, true, fmt.Errorf("failed to decode bootstrap response: %w", err)
	}

	if payload.WorkspaceID == "" || payload.CallbackToken == "" {
		return nil, false, errors.New("bootstrap response missing required fields")
	}

	if payload.WorkspaceID != cfg.WorkspaceID {
		return nil, false, fmt.Errorf("bootstrap workspace mismatch: expected %s, got %s", cfg.WorkspaceID, payload.WorkspaceID)
	}

	githubToken := ""
	if payload.GitHubToken != nil {
		githubToken = *payload.GitHubToken
	}
	gitUserName := ""
	if payload.GitUserName != nil {
		gitUserName = *payload.GitUserName
	}
	gitUserEmail := ""
	if payload.GitUserEmail != nil {
		gitUserEmail = *payload.GitUserEmail
	}
	githubID := ""
	if payload.GitHubID != nil {
		githubID = *payload.GitHubID
	}

	return &bootstrapState{
		WorkspaceID:   payload.WorkspaceID,
		CallbackToken: payload.CallbackToken,
		GitHubToken:   githubToken,
		GitUserName:   strings.TrimSpace(gitUserName),
		GitUserEmail:  strings.TrimSpace(gitUserEmail),
		GitHubID:      strings.TrimSpace(githubID),
	}, false, nil
}

func ensureRepositoryReady(ctx context.Context, cfg *config.Config, state *bootstrapState, volumeName string) error {
	if cfg.Repository == "" {
		slog.Info("Repository is empty, skipping clone step")
		return nil
	}

	branch := cfg.Branch
	if branch == "" {
		branch = "main"
	}
	cloneBranch := strings.TrimSpace(cfg.BaseBranch)
	if cloneBranch == "" {
		cloneBranch = branch
	}

	repoURL := normalizeRepoURL(firstNonEmptyString(cfg.CloneURL, cfg.Repository))
	cloneToken := ""
	if state != nil {
		cloneToken = state.GitHubToken
	}

	cloneURL, err := withGitToken(repoURL, cloneToken, cfg)
	if err != nil {
		return fmt.Errorf("failed to prepare clone URL: %w", err)
	}

	repoDirName := config.DeriveRepoDirName(cfg.Repository)
	if repoDirName == "" {
		repoDirName = "workspace"
	}

	// Always clone to the host filesystem. The devcontainer CLI needs the project
	// on the host to discover .devcontainer/ configs and resolve Dockerfile paths.
	gitDir := filepath.Join(cfg.WorkspaceDir, ".git")
	if _, err := os.Stat(gitDir); err == nil {
		slog.Info("Repository already present, skipping clone", "workspaceDir", cfg.WorkspaceDir)
	} else {
		if err := os.MkdirAll(filepath.Dir(cfg.WorkspaceDir), 0o755); err != nil {
			return fmt.Errorf("failed to create workspace parent directory: %w", err)
		}

		if err := clearWorkspaceDirForClone(cfg.WorkspaceDir); err != nil {
			return fmt.Errorf("failed to clean workspace directory: %w", err)
		}

		slog.Info("Cloning repository", "repository", cfg.Repository, "branch", cloneBranch, "checkoutBranch", branch, "workspaceDir", cfg.WorkspaceDir)
		// Never add --single-branch: a single-branch clone has no
		// refs/remotes/origin/HEAD, which session snapshots use to leave
		// default-branch history out of the WIP bundle
		// (internal/server/session_snapshot_bundle.go).
		cmd := exec.CommandContext(ctx, gitBinaryPath, "clone", "--branch", cloneBranch, cloneURL, cfg.WorkspaceDir)
		output, err := cmd.CombinedOutput()
		if err != nil {
			return fmt.Errorf("git clone failed: %w: %s", err, redactSecret(strings.TrimSpace(string(output)), cloneToken))
		}

		// Persist origin without embedded credentials.
		cmd = exec.CommandContext(ctx, gitBinaryPath, "-C", cfg.WorkspaceDir, "remote", "set-url", "origin", repoURL)
		output, err = cmd.CombinedOutput()
		if err != nil {
			return fmt.Errorf("failed to sanitize repository origin URL: %w: %s", err, strings.TrimSpace(string(output)))
		}

		if err := createCheckoutBranch(ctx, cfg.WorkspaceDir, cloneBranch, branch); err != nil {
			return err
		}

		// Initialize same-org GitHub submodules using the multi-repo scoped token.
		// Best-effort: submodule access depends on the project's Repository Access
		// selection, so failures here must not block the primary clone.
		initSubmodules(ctx, cfg.WorkspaceDir, cloneToken)
	}

	gitrepo.ConfigureInternalRemote(ctx, cfg.WorkspaceDir, cfg.InternalGitURL)

	// When using a Docker volume, populate it from the host clone. The host clone
	// stays for devcontainer CLI config discovery; the volume copy is what the
	// container actually uses at runtime (no bind-mount permission issues).
	if volumeName != "" {
		return populateVolumeFromHost(ctx, cfg.WorkspaceDir, volumeName, repoDirName)
	}

	return nil
}

// initSubmodules clones and checks out the repository's GitHub submodules using
// the multi-repo scoped installation token via an inline `insteadOf` rewrite, so
// the token is never persisted to `.git/config` or the submodule remotes. It is
// best-effort: when the repo has no `.gitmodules`, or a submodule points at a
// repo outside the project's Repository Access selection, the operation is logged
// and skipped rather than failing the workspace bootstrap. The primary clone has
// already succeeded by the time this runs.
func initSubmodules(ctx context.Context, workspaceDir, token string) {
	gitmodulesPath := filepath.Join(workspaceDir, ".gitmodules")
	if _, err := os.Stat(gitmodulesPath); err != nil {
		// No submodules — nothing to do.
		return
	}

	args := []string{"-C", workspaceDir}
	if token != "" {
		// Rewrite GitHub remote URLs to embed the token only for the duration of
		// this command. Covers https and scp-like ssh submodule URL forms.
		tokenHTTPS := fmt.Sprintf("https://x-access-token:%s@github.com/", token)
		args = append(args,
			"-c", fmt.Sprintf("url.%s.insteadOf=https://github.com/", tokenHTTPS),
			"-c", fmt.Sprintf("url.%s.insteadOf=git@github.com:", tokenHTTPS),
			"-c", fmt.Sprintf("url.%s.insteadOf=ssh://git@github.com/", tokenHTTPS),
		)
	}
	args = append(args, "submodule", "update", "--init", "--recursive")

	// NOSONAR - git is resolved from the controlled VM-agent PATH, identical to the
	// accepted clone/remote exec calls above; arguments are not attacker-controlled.
	cmd := exec.CommandContext(ctx, gitBinaryPath, args...) // NOSONAR
	output, err := cmd.CombinedOutput()
	if err != nil {
		slog.Warn("Submodule initialization failed (non-fatal)",
			"error", err,
			"output", redactSecret(strings.TrimSpace(string(output)), token))
		return
	}
	slog.Info("Submodules initialized", "workspaceDir", workspaceDir)
}

// ensureDevcontainerFallback starts a container using the default devcontainer image,
// deliberately skipping the project's .devcontainer config. Used by lightweight mode
// to avoid the expensive devcontainer build while still providing a working container
// with git clone, git credentials, and agent support.
func ensureDevcontainerFallback(ctx context.Context, cfg *config.Config, volumeName, credHelperHostPath string) (bool, error) {
	if _, err := findDevcontainerID(ctx, cfg); err == nil {
		slog.Info("Container already running (lightweight)", "labelKey", cfg.ContainerLabelKey, "labelValue", cfg.ContainerLabelValue)
		ensureContainerUserResolved(ctx, cfg, "")
		if err := ensureWorkspaceOwnership(ctx, cfg); err != nil {
			return false, err
		}
		return false, nil
	}

	if err := waitForCommand(ctx, "devcontainer"); err != nil {
		return false, fmt.Errorf("devcontainer CLI never became available: %w", err)
	}

	slog.Info("Starting lightweight container (default image)", "workspaceDir", cfg.WorkspaceDir)
	buildCtx, buildCancel := devcontainerBuildContext(ctx, cfg)
	defer buildCancel()
	if _, err := runLightweightDevcontainerWithDefault(buildCtx, cfg, volumeName, credHelperHostPath); err != nil {
		return false, err
	}

	ensureContainerUserResolved(ctx, cfg, "")
	if err := ensureWorkspaceOwnership(ctx, cfg); err != nil {
		return false, err
	}
	return false, nil
}

// ensureDevcontainerReady builds and starts the devcontainer for the workspace.
// It returns (usedFallback, error) where usedFallback is true if the repo's own
// devcontainer config failed and the default image was used instead.
//
// When volumeName is non-empty, the devcontainer is started with a named Docker
// volume mounted at /workspaces instead of the default bind mount. This eliminates
// host/container permission mismatches because the container user owns everything
// inside the volume.
//
// cacheRef is an optional container image reference for cache-from. When non-empty,
// it is injected into override configs as a cacheFrom source and the built image
// is pushed to this ref asynchronously after a successful build.
func ensureDevcontainerReady(ctx context.Context, cfg *config.Config, volumeName, credHelperHostPath, devcontainerConfigName, cacheRef string) (bool, error) {
	if _, err := findDevcontainerID(ctx, cfg); err == nil {
		slog.Info("Devcontainer already running", "labelKey", cfg.ContainerLabelKey, "labelValue", cfg.ContainerLabelValue)
		ensureContainerUserResolved(ctx, cfg, devcontainerConfigName)
		if err := ensureWorkspaceOwnership(ctx, cfg); err != nil {
			return false, err
		}
		return false, nil
	}

	if devcontainerConfigName != "" {
		configPath := namedDevcontainerConfigPath(cfg.WorkspaceDir, devcontainerConfigName)
		if _, err := os.Stat(configPath); err != nil {
			if os.IsNotExist(err) {
				return false, fmt.Errorf("devcontainer config %q not found at %s", devcontainerConfigName, configPath)
			}
			return false, fmt.Errorf("failed to inspect devcontainer config %q at %s: %w", devcontainerConfigName, configPath, err)
		}
	}

	// Wait for devcontainer CLI to be available. Cloud-init installs Node.js and
	// devcontainer CLI asynchronously AFTER the VM Agent starts — there is a race
	// where the agent tries to run "devcontainer up" before the CLI exists.
	if err := waitForCommand(ctx, "devcontainer"); err != nil {
		return false, fmt.Errorf("devcontainer CLI never became available: %w", err)
	}

	slog.Info("Starting devcontainer for workspace", "workspaceDir", cfg.WorkspaceDir)

	// Best-effort cache pull: try to pull the cached image so Docker can use
	// its layers during the build. Failures are non-fatal.
	cacheImagePulled := false
	if cacheRef != "" {
		if pullErr := cache.PullCacheImage(ctx, cacheRef); pullErr != nil {
			slog.Info("No cache image available (building from scratch)", "ref", cacheRef, "reason", pullErr)
		} else {
			slog.Info("Cache hit: pulled devcontainer cache image", "ref", cacheRef)
			cacheImagePulled = true
		}
	}
	// Only inject cacheFrom if we actually pulled the image.
	effectiveCacheRef := ""
	if cacheImagePulled {
		effectiveCacheRef = cacheRef
	}

	hasConfig := hasDevcontainerConfig(cfg.WorkspaceDir)
	usedFallback := false

	if hasConfig {
		// Try with repo's own devcontainer config first.
		// When using a volume, resolve the repo config through `devcontainer
		// read-configuration` and inject workspaceMount/workspaceFolder into the
		// merged config so required fields (image/dockerFile/dockerComposeFile)
		// remain intact.
		var overridePath string
		if volumeName != "" {
			var mountErr error
			overridePath, mountErr = writeMountOverrideConfig(ctx, cfg, volumeName, credHelperHostPath, devcontainerConfigName, effectiveCacheRef)
			if mountErr != nil {
				slog.Warn("Failed to prepare repo mount override config, falling back to default image", "error", mountErr)
				fallbackOutput := []byte(fmt.Sprintf("failed to prepare repo devcontainer mount override: %v\n", mountErr))
				var fallbackErr error
				usedFallback, fallbackErr = fallbackToDefaultDevcontainer(ctx, cfg, volumeName, credHelperHostPath, mountErr, fallbackOutput)
				if fallbackErr != nil {
					return false, fallbackErr
				}
			}
			defer os.Remove(overridePath)
		} else if credHelperHostPath != "" {
			// Repo has config but no volume — use a credential-only override.
			var credErr error
			overridePath, credErr = writeCredentialOverrideConfig(credHelperHostPath, effectiveCacheRef)
			if credErr != nil {
				slog.Warn("Failed to write credential override config", "error", credErr)
				// Non-fatal: continue without pre-mounted credential helper.
			}
			if overridePath != "" {
				defer os.Remove(overridePath)
			}
		} else if effectiveCacheRef != "" {
			// No volume, no credential helper, but we have a cache ref —
			// write a cache-only override config.
			var cacheErr error
			overridePath, cacheErr = writeCacheOnlyOverrideConfig(effectiveCacheRef)
			if cacheErr != nil {
				slog.Warn("Failed to write cache override config", "error", cacheErr)
			}
			if overridePath != "" {
				defer os.Remove(overridePath)
			}
		}

		if !usedFallback {
			args := devcontainerUpArgs(cfg, overridePath, devcontainerConfigName)
			if cfg.AdditionalFeatures != "" {
				slog.Info("Repo has its own devcontainer config, skipping additional-features injection")
			}

			buildCtx, buildCancel := devcontainerBuildContext(ctx, cfg)
			cmd := exec.CommandContext(buildCtx, "devcontainer", args...)
			output, err := cmd.CombinedOutput()
			buildCancel() // Release timer immediately; fallback uses parent ctx.
			if err != nil {
				// Repo config failed — log the error and fall back to default image.
				slog.Warn("Devcontainer build failed with repo config, falling back to default image", "error", err, "output", strings.TrimSpace(string(output)), "timedOut", buildCtx.Err() == context.DeadlineExceeded)
				var fallbackErr error
				usedFallback, fallbackErr = fallbackToDefaultDevcontainer(ctx, cfg, volumeName, credHelperHostPath, err, output)
				if fallbackErr != nil {
					return false, fallbackErr
				}
			}
		}
	} else {
		// No config — use the lightweight default image. Repos without a
		// devcontainer have nothing project-specific to build, so avoid
		// devcontainer Features and the slower build path entirely.
		slog.Info("No repo devcontainer config found; using lightweight default image", "workspaceDir", cfg.WorkspaceDir)
		buildCtx, buildCancel := devcontainerBuildContext(ctx, cfg)
		_, err := runLightweightDevcontainerWithDefault(buildCtx, cfg, volumeName, credHelperHostPath)
		buildCancel()
		if err != nil {
			return false, err
		}
	}

	if !usedFallback {
		clearBuildErrorArtifacts(ctx, cfg, volumeName)
	}

	// Best-effort async cache push: tag and push the built image in the background.
	// Only push when the build succeeded with the repo's own config (not fallback).
	if cacheRef != "" && !usedFallback && hasConfig {
		labelKey := cfg.ContainerLabelKey
		labelValue := cfg.ContainerLabelValue
		cachePushTimeout := cfg.DevcontainerCachePushTimeout
		if cachePushTimeout <= 0 {
			cachePushTimeout = config.DefaultDevcontainerCachePushTimeout
		}
		go func() {
			pushCtx, pushCancel := context.WithTimeout(context.Background(), cachePushTimeout)
			defer pushCancel()
			if pushErr := cache.PushCacheImage(pushCtx, labelKey, labelValue, cacheRef); pushErr != nil {
				slog.Warn("Cache image push failed (non-fatal)", "ref", cacheRef, "error", pushErr)
			}
		}()
	}

	ensureContainerUserResolved(ctx, cfg, devcontainerConfigName)
	if err := ensureWorkspaceOwnership(ctx, cfg); err != nil {
		return false, err
	}
	return usedFallback, nil
}

// devcontainerBuildContext wraps the parent context with a DevcontainerBuildTimeout deadline.
// This prevents devcontainer up from hanging indefinitely when network/apt operations fail.
// If DevcontainerBuildTimeout is zero (e.g. DEVCONTAINER_BUILD_TIMEOUT=0), no deadline is
// applied and only parent cancellation is forwarded.
func devcontainerBuildContext(parent context.Context, cfg *config.Config) (context.Context, context.CancelFunc) {
	if cfg.DevcontainerBuildTimeout > 0 {
		slog.Debug("Applying devcontainer build timeout", "timeout", cfg.DevcontainerBuildTimeout)
		return context.WithTimeout(parent, cfg.DevcontainerBuildTimeout)
	}
	return context.WithCancel(parent)
}

// injectAptRetryConfig injects apt retry and timeout configuration into a running container.
// This makes apt operations resilient to transient network failures regardless of cloud provider.
// Non-fatal: if injection fails, apt will use default settings (no retries).
func injectAptRetryConfig(ctx context.Context, containerID string) {
	retryScript := `mkdir -p /etc/apt/apt.conf.d && printf 'Acquire::Retries "3";\nAcquire::http::Timeout "30";\nAcquire::https::Timeout "30";\n' > /etc/apt/apt.conf.d/80-retries`
	cmd := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "sh", "-c", retryScript)
	output, err := cmd.CombinedOutput()
	if err != nil {
		slog.Warn("Failed to inject apt retry config into container (non-fatal)", "error", err, "output", strings.TrimSpace(string(output)))
		return
	}
	slog.Info("Injected apt retry config into container", "containerID", containerID)
}

// injectAptMirrorConfig injects provider-specific apt mirror configuration into a running container.
// This ensures containers on Hetzner use mirror.hetzner.com instead of archive.ubuntu.com,
// which is slow/unreachable through Docker bridge NAT on Hetzner networks.
// Non-fatal: if injection fails, apt will fall back to default archive.ubuntu.com.
func injectAptMirrorConfig(ctx context.Context, cfg *config.Config, containerID string) {
	if cfg.Provider == "" {
		return
	}

	mirror := resolveAptMirror(cfg.Provider)
	if mirror == "" {
		return
	}

	if !isValidMirrorHostname(mirror) {
		slog.Warn("APT_MIRROR value looks unsafe, skipping injection", "mirror", mirror, "provider", cfg.Provider)
		return
	}

	// Uses exec.Command with containerID as a direct argument (not shell-interpolated)
	// to prevent any injection via containerID.
	cmd := exec.CommandContext(ctx, "/usr/bin/docker", "exec", "-u", "root", containerID, "sh", "-c", buildAptMirrorScript(mirror))
	output, err := cmd.CombinedOutput()
	if err != nil {
		slog.Warn("Failed to inject apt mirror config into container (non-fatal)", "error", err, "output", strings.TrimSpace(string(output)), "provider", cfg.Provider)
		return
	}
	slog.Info("Injected apt mirror config into container", "provider", cfg.Provider, "containerID", containerID, "mirror", mirror)
}

func buildAptMirrorScript(mirror string) string {
	return fmt.Sprintf(`set -eu
tmp="$(mktemp -d /tmp/sam-apt-mirror.XXXXXX)"
log="$tmp/apt-update.log"
lists="$tmp/lists"
cache="$tmp/cache"
mkdir -p "$lists/partial" "$cache/partial"
restore() {
  [ -f "$tmp/sources.list" ] && cp "$tmp/sources.list" /etc/apt/sources.list || true
  [ -f "$tmp/ubuntu.sources" ] && cp "$tmp/ubuntu.sources" /etc/apt/sources.list.d/ubuntu.sources || true
}
[ -f /etc/apt/sources.list ] && cp /etc/apt/sources.list "$tmp/sources.list" || true
[ -f /etc/apt/sources.list.d/ubuntu.sources ] && cp /etc/apt/sources.list.d/ubuntu.sources "$tmp/ubuntu.sources" || true
[ -f /etc/apt/sources.list ] && sed -i 's|http://archive.ubuntu.com|http://%[1]s|g; s|http://security.ubuntu.com|http://%[1]s|g' /etc/apt/sources.list || true
[ -f /etc/apt/sources.list.d/ubuntu.sources ] && sed -i 's|http://archive.ubuntu.com|http://%[1]s|g; s|http://security.ubuntu.com|http://%[1]s|g' /etc/apt/sources.list.d/ubuntu.sources || true
if ! apt-get update -o Dir::State::Lists="$lists" -o Dir::Cache::Archives="$cache" >"$log" 2>&1; then
  restore
  cat "$log"
  rm -rf "$tmp"
  exit 1
fi
rm -rf "$tmp"`, mirror)
}

// resolveAptMirror returns the apt mirror hostname for the given cloud provider.
// Returns empty string if no specific mirror is configured for the provider.
func resolveAptMirror(provider string) string {
	switch provider {
	case "hetzner":
		return "mirror.hetzner.com"
	default:
		return ""
	}
}

// isValidMirrorHostname validates that a mirror value contains only safe hostname characters.
var validMirrorRe = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9.\-]*[a-zA-Z0-9])?$`)

func isValidMirrorHostname(mirror string) bool {
	return validMirrorRe.MatchString(mirror)
}

func fallbackToDefaultDevcontainer(
	ctx context.Context,
	cfg *config.Config,
	volumeName string,
	credHelperHostPath string,
	originalErr error,
	output []byte,
) (bool, error) {
	if len(bytes.TrimSpace(output)) == 0 {
		output = []byte(fmt.Sprintf("devcontainer setup failed: %v\n", originalErr))
	}

	// Never start fallback if we cannot persist error artifacts first.
	// This guarantees recovery containers always have diagnostics attached.
	if err := persistBuildErrorArtifacts(ctx, cfg, volumeName, output); err != nil {
		return false, fmt.Errorf("failed to persist devcontainer build logs; aborting fallback: %w (original error: %v)", err, originalErr)
	}

	// Remove the stale container left by the failed first attempt.
	// Without this, devcontainer up --override-config can reuse the existing
	// broken container instead of creating a new one from the fallback image.
	removeStaleContainers(ctx, cfg)

	if _, err := runDevcontainerWithDefault(ctx, cfg, volumeName, credHelperHostPath); err != nil {
		return false, fmt.Errorf("devcontainer fallback also failed: %w (original error: %v)", err, originalErr)
	}

	slog.Info("Devcontainer fallback succeeded with default image")
	return true, nil
}

// devcontainerUpArgs builds the argument slice for `devcontainer up`.
// When overrideConfigPath is non-empty, it adds --override-config.
// When devcontainerConfigName is non-empty, it adds --config pointing to the
// named subdirectory under .devcontainer/.
// Volume mount settings are injected via the workspaceMount property in the
// override config (NOT via the --mount CLI flag, which only adds supplementary
// mounts and does not replace the default workspace bind mount).
func devcontainerUpArgs(cfg *config.Config, overrideConfigPath, devcontainerConfigName string) []string {
	args := []string{"up", "--workspace-folder", cfg.WorkspaceDir}

	if devcontainerConfigName != "" {
		args = append(args, "--config", namedDevcontainerConfigPath(cfg.WorkspaceDir, devcontainerConfigName))
	}

	if overrideConfigPath != "" {
		args = append(args, "--override-config", overrideConfigPath)
	}

	return args
}

func namedDevcontainerConfigPath(workspaceDir, devcontainerConfigName string) string {
	return filepath.Join(workspaceDir, devcontainerDirname, devcontainerConfigName, devcontainerFilename)
}

type devcontainerReadConfigurationResult struct {
	Outcome             string                 `json:"outcome"`
	Message             string                 `json:"message"`
	Description         string                 `json:"description"`
	MergedConfiguration map[string]interface{} `json:"mergedConfiguration"`
}

func hasReadConfigurationPayloadData(payload *devcontainerReadConfigurationResult) bool {
	if payload == nil {
		return false
	}

	return payload.Outcome != "" ||
		payload.Message != "" ||
		payload.Description != "" ||
		len(payload.MergedConfiguration) > 0
}

func parseReadConfigurationCandidate(candidate string) (*devcontainerReadConfigurationResult, bool) {
	var payload devcontainerReadConfigurationResult
	decoder := json.NewDecoder(strings.NewReader(candidate))
	if err := decoder.Decode(&payload); err != nil {
		return nil, false
	}

	if !hasReadConfigurationPayloadData(&payload) {
		return nil, false
	}

	return &payload, true
}

func parseDevcontainerReadConfigurationOutput(output string) (*devcontainerReadConfigurationResult, error) {
	trimmed := strings.TrimSpace(output)
	if trimmed == "" {
		return nil, errors.New("empty read-configuration output")
	}

	// read-configuration output can include mixed logs + JSON payload and may
	// include JSON log lines that are not the final result. Scan from the end
	// and pick the latest payload that includes mergedConfiguration when possible.
	var fallback *devcontainerReadConfigurationResult
	for i := len(trimmed) - 1; i >= 0; i-- {
		if trimmed[i] != '{' {
			continue
		}

		payload, ok := parseReadConfigurationCandidate(trimmed[i:])
		if !ok {
			continue
		}
		if len(payload.MergedConfiguration) > 0 {
			return payload, nil
		}
		if fallback == nil {
			fallback = payload
		}
	}
	if fallback != nil {
		return fallback, nil
	}

	return nil, fmt.Errorf("unable to parse read-configuration JSON output: %s", trimmed)
}

func hasMergedRuntimeSource(merged map[string]interface{}) bool {
	if len(merged) == 0 {
		return false
	}

	for _, key := range []string{"image", "dockerFile", "dockerComposeFile"} {
		value, ok := merged[key]
		if !ok {
			continue
		}
		switch v := value.(type) {
		case string:
			if strings.TrimSpace(v) != "" {
				return true
			}
		case []interface{}:
			if len(v) > 0 {
				return true
			}
		}
	}

	// Also check for the "build" object — devcontainer configs using
	// "build": { "dockerfile": "..." } place the runtime source under a
	// nested "build" key rather than a top-level "dockerFile".
	if buildVal, ok := merged["build"]; ok {
		if buildMap, ok := buildVal.(map[string]interface{}); ok {
			if df, ok := buildMap["dockerfile"]; ok {
				if s, ok := df.(string); ok && strings.TrimSpace(s) != "" {
					return true
				}
			}
		}
	}

	return false
}

func normalizeMergedLifecycleCommands(merged map[string]interface{}) {
	if len(merged) == 0 {
		return
	}

	// read-configuration returns normalized lifecycle command arrays under
	// plural keys. devcontainer up expects the singular schema keys.
	keyMap := map[string]string{
		"onCreateCommands":      "onCreateCommand",
		"updateContentCommands": "updateContentCommand",
		"postCreateCommands":    "postCreateCommand",
		"postStartCommands":     "postStartCommand",
		"postAttachCommands":    "postAttachCommand",
	}

	for pluralKey, singularKey := range keyMap {
		value, ok := merged[pluralKey]
		if !ok {
			continue
		}
		if _, hasSingular := merged[singularKey]; !hasSingular {
			merged[singularKey] = normalizeLifecycleCommandValue(value)
		}
		delete(merged, pluralKey)
	}
}

func normalizeLifecycleCommandValue(value interface{}) interface{} {
	commands, ok := value.([]interface{})
	if !ok {
		return value
	}

	parts := make([]string, 0, len(commands))
	for _, command := range commands {
		str, ok := command.(string)
		if !ok {
			return value
		}
		trimmed := strings.TrimSpace(str)
		if trimmed == "" {
			continue
		}
		parts = append(parts, trimmed)
	}

	switch len(parts) {
	case 0:
		return ""
	case 1:
		return parts[0]
	default:
		return strings.Join(parts, " && ")
	}
}

const (
	containerUserSourceReadConfiguration = "read-configuration"
	containerUserSourceMetadata          = "devcontainer.metadata"
	containerUserSourceExecFallback      = "docker exec id -un fallback"
)

func runReadConfiguration(ctx context.Context, workspaceDir, devcontainerConfigName string) (*devcontainerReadConfigurationResult, error) {
	args := []string{
		containerUserSourceReadConfiguration,
		"--workspace-folder", workspaceDir,
		"--include-merged-configuration",
	}
	if devcontainerConfigName != "" {
		configPath := namedDevcontainerConfigPath(workspaceDir, devcontainerConfigName)
		args = append(args, "--config", configPath)
	}
	cmd := exec.CommandContext(ctx, "devcontainer", args...)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("devcontainer read-configuration failed: %w: %s", err, strings.TrimSpace(string(output)))
	}

	readResult, err := parseDevcontainerReadConfigurationOutput(string(output))
	if err != nil {
		return nil, fmt.Errorf("failed to parse devcontainer read-configuration output: %w", err)
	}
	if strings.TrimSpace(readResult.Outcome) != "" && readResult.Outcome != "success" {
		return nil, fmt.Errorf("devcontainer read-configuration returned %q: %s %s", readResult.Outcome, readResult.Message, readResult.Description)
	}

	return readResult, nil
}

func extractContainerUserFromMergedConfiguration(merged map[string]interface{}) string {
	for _, key := range []string{"remoteUser", "containerUser"} {
		value, ok := merged[key]
		if !ok {
			continue
		}
		asString, ok := value.(string)
		if !ok {
			continue
		}
		if trimmed := strings.TrimSpace(asString); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func extractContainerUserFromMetadataLabel(raw string) string {
	var entries []map[string]interface{}
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &entries); err != nil {
		return ""
	}

	resolved := ""
	for _, entry := range entries {
		for _, key := range []string{"remoteUser", "containerUser"} {
			value, ok := entry[key]
			if !ok {
				continue
			}
			asString, ok := value.(string)
			if !ok {
				continue
			}
			if trimmed := strings.TrimSpace(asString); trimmed != "" {
				// Keep the last value in metadata order (later entries are more specific).
				resolved = trimmed
			}
		}
	}
	return resolved
}

func detectContainerUserFromReadConfiguration(ctx context.Context, cfg *config.Config, devcontainerConfigName string) string {
	readResult, err := runReadConfiguration(ctx, cfg.WorkspaceDir, devcontainerConfigName)
	if err != nil {
		slog.Warn("Container user detection: read-configuration unavailable", "error", err)
		return ""
	}

	user := extractContainerUserFromMergedConfiguration(readResult.MergedConfiguration)
	if user == "" {
		slog.Info("Container user detection: read-configuration returned no remote/container user")
	}
	return user
}

func detectContainerUserFromMetadata(ctx context.Context, cfg *config.Config) string {
	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		slog.Warn("Container user detection: failed to resolve running container for metadata lookup", "error", err)
		return ""
	}

	cmd := exec.CommandContext(
		ctx,
		"docker",
		"inspect",
		"--format",
		"{{json (index .Config.Labels \"devcontainer.metadata\")}}",
		containerID,
	)
	output, err := cmd.CombinedOutput()
	if err != nil {
		slog.Warn("Container user detection: docker inspect metadata failed", "error", err, "output", strings.TrimSpace(string(output)))
		return ""
	}

	var encoded *string
	if err := json.Unmarshal(bytes.TrimSpace(output), &encoded); err != nil {
		slog.Warn("Container user detection: failed to decode metadata label payload", "error", err)
		return ""
	}
	if encoded == nil || strings.TrimSpace(*encoded) == "" {
		return ""
	}

	return extractContainerUserFromMetadataLabel(*encoded)
}

func detectContainerUserFromExec(ctx context.Context, cfg *config.Config) string {
	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		slog.Warn("Container user detection: failed to resolve running container for exec fallback", "error", err)
		return ""
	}

	cmd := exec.CommandContext(ctx, "docker", "exec", containerID, "id", "-un")
	output, err := cmd.CombinedOutput()
	if err != nil {
		slog.Warn("Container user detection: docker exec id fallback failed", "error", err, "output", strings.TrimSpace(string(output)))
		return ""
	}

	return strings.TrimSpace(string(output))
}

type containerUserDetector struct {
	source          string
	missingUserLog  string
	detectedUserLog string
	detectUser      func() string
}

func ensureContainerUserResolved(ctx context.Context, cfg *config.Config, devcontainerConfigName string) {
	override := strings.TrimSpace(cfg.ContainerUser)
	if override != "" {
		slog.Info("Container user override active", "containerUser", override)
		cfg.ContainerUser = override
		return
	}

	detectors := []containerUserDetector{
		{
			source:          containerUserSourceReadConfiguration,
			missingUserLog:  "Ignoring read-configuration devcontainer user because it is absent from the running container",
			detectedUserLog: "Detected devcontainer user via read-configuration",
			detectUser: func() string {
				return detectContainerUserFromReadConfiguration(ctx, cfg, devcontainerConfigName)
			},
		},
		{
			source:          containerUserSourceMetadata,
			missingUserLog:  "Ignoring devcontainer.metadata user because it is absent from the running container",
			detectedUserLog: "Detected devcontainer user via devcontainer.metadata",
			detectUser: func() string {
				return detectContainerUserFromMetadata(ctx, cfg)
			},
		},
		{
			source:          containerUserSourceExecFallback,
			missingUserLog:  "Detected devcontainer user does not exist in running container",
			detectedUserLog: "Detected devcontainer user via docker exec fallback",
			detectUser: func() string {
				return detectContainerUserFromExec(ctx, cfg)
			},
		},
	}

	for _, detector := range detectors {
		if applyDetectedContainerUser(ctx, cfg, detector) {
			return
		}
	}

	slog.Warn("Unable to detect devcontainer user; docker exec will use container default user")
}

func applyDetectedContainerUser(ctx context.Context, cfg *config.Config, detector containerUserDetector) bool {
	detected := detector.detectUser()
	if detected == "" {
		return false
	}
	if !detectedContainerUserExists(ctx, cfg, detected, detector.source) {
		slog.Warn(detector.missingUserLog, "source", detector.source, "user", detected)
		return false
	}

	cfg.ContainerUser = detected
	if detected == "root" {
		slog.Warn("Detected devcontainer user is root", "source", detector.source)
	} else {
		slog.Info(detector.detectedUserLog, "user", detected)
	}
	return true
}

func detectedContainerUserExists(ctx context.Context, cfg *config.Config, user, source string) bool {
	user = strings.TrimSpace(user)
	if user == "" || user == "root" {
		return user != ""
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		slog.Info("Container user detection: running container unavailable for user validation", "source", source, "user", user, "error", err)
		return true
	}

	if _, err := resolveContainerUserID(ctx, containerID, user, "-u", "uid"); err != nil {
		slog.Warn("Container user detection: detected user is absent from running container", "source", source, "user", user, "error", err)
		return false
	}
	return true
}

func ensureWorkspaceOwnership(ctx context.Context, cfg *config.Config) error {
	if cfg == nil {
		return nil
	}

	user := strings.TrimSpace(cfg.ContainerUser)
	if user == "" || user == "root" {
		return nil
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		return fmt.Errorf("failed to locate devcontainer for workspace ownership: %w", err)
	}

	uid, err := resolveContainerUserID(ctx, containerID, user, "-u", "uid")
	if err != nil {
		return err
	}
	gid, err := resolveContainerUserID(ctx, containerID, user, "-g", "gid")
	if err != nil {
		return err
	}

	ownerUID, ownerGID, err := statContainerPathOwnership(ctx, containerID, "/workspaces")
	if err != nil {
		return err
	}
	if ownerUID == uid && ownerGID == gid {
		slog.Info("Workspace ownership already set", "user", user, "uid", uid, "gid", gid)
		return nil
	}

	cmd := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "chown", "-R", uid+":"+gid, "/workspaces")
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to chown /workspaces to %s (%s:%s): %w: %s", user, uid, gid, err, strings.TrimSpace(string(output)))
	}
	slog.Info("Adjusted /workspaces ownership", "user", user, "uid", uid, "gid", gid)
	return nil
}

func resolveContainerUserID(ctx context.Context, containerID, user, flag, label string) (string, error) {
	cmd := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "id", flag, user)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("failed to resolve %s for user %s: %w: %s", label, user, err, strings.TrimSpace(string(output)))
	}

	return parseNumericID(fmt.Sprintf("%s for user %s", label, user), string(output))
}

func parseNumericID(label, value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return "", fmt.Errorf("%s is empty", label)
	}
	for _, ch := range trimmed {
		if ch < '0' || ch > '9' {
			return "", fmt.Errorf("%s is not numeric: %q", label, trimmed)
		}
	}
	return trimmed, nil
}

func statContainerPathOwnership(ctx context.Context, containerID, path string) (string, string, error) {
	cmd := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "stat", "-c", "%u:%g", path)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return "", "", fmt.Errorf("failed to stat %s ownership: %w: %s", path, err, strings.TrimSpace(string(output)))
	}

	parts := strings.Split(strings.TrimSpace(string(output)), ":")
	if len(parts) != 2 {
		return "", "", fmt.Errorf("unexpected stat output for %s: %q", path, strings.TrimSpace(string(output)))
	}
	uid, err := parseNumericID("uid for "+path, parts[0])
	if err != nil {
		return "", "", err
	}
	gid, err := parseNumericID("gid for "+path, parts[1])
	if err != nil {
		return "", "", err
	}
	return uid, gid, nil
}

// writeMountOverrideConfig resolves the repo devcontainer configuration via
// `devcontainer read-configuration` and writes a full override config that
// includes workspaceMount/workspaceFolder for named-volume workspaces.
// When cacheFrom is non-empty, it is injected as a cacheFrom source for the build.
func writeMountOverrideConfig(ctx context.Context, cfg *config.Config, volumeName, credHelperHostPath, devcontainerConfigName, cacheFrom string) (string, error) {
	repoDirName := config.DeriveRepoDirName(cfg.Repository)
	if repoDirName == "" {
		repoDirName = filepath.Base(cfg.WorkspaceDir)
	}

	readResult, err := runReadConfiguration(ctx, cfg.WorkspaceDir, devcontainerConfigName)
	if err != nil {
		return "", err
	}
	if len(readResult.MergedConfiguration) == 0 {
		return "", errors.New("devcontainer read-configuration returned empty mergedConfiguration")
	}
	if !hasMergedRuntimeSource(readResult.MergedConfiguration) {
		return "", errors.New("devcontainer read-configuration mergedConfiguration missing image/dockerFile/dockerComposeFile")
	}

	normalizeMergedLifecycleCommands(readResult.MergedConfiguration)
	readResult.MergedConfiguration["workspaceMount"] = fmt.Sprintf("source=%s,target=/workspaces,type=volume", volumeName)
	readResult.MergedConfiguration["workspaceFolder"] = fmt.Sprintf("/workspaces/%s", repoDirName)

	// Add credential helper mount and containerEnv if a host path is provided.
	if credHelperHostPath != "" {
		mountEntry := credentialHelperMountEntry(credHelperHostPath)
		if existing, ok := readResult.MergedConfiguration["mounts"]; ok {
			if arr, ok := existing.([]interface{}); ok {
				readResult.MergedConfiguration["mounts"] = append(arr, mountEntry)
			} else {
				readResult.MergedConfiguration["mounts"] = []string{mountEntry}
			}
		} else {
			readResult.MergedConfiguration["mounts"] = []string{mountEntry}
		}

		envEntries := credentialHelperContainerEnv()
		if existing, ok := readResult.MergedConfiguration["containerEnv"]; ok {
			if envMap, ok := existing.(map[string]interface{}); ok {
				for k, v := range envEntries {
					envMap[k] = v
				}
			} else {
				readResult.MergedConfiguration["containerEnv"] = envEntries
			}
		} else {
			readResult.MergedConfiguration["containerEnv"] = envEntries
		}
	}

	// Inject cache-from source if available.
	if cacheFrom != "" {
		readResult.MergedConfiguration["cacheFrom"] = []string{cacheFrom}
	}

	configJSON, err := json.MarshalIndent(readResult.MergedConfiguration, "", "  ")
	if err != nil {
		return "", fmt.Errorf("failed to marshal merged mount override config: %w", err)
	}
	configJSON = append(configJSON, '\n')

	tmpFile, err := os.CreateTemp("", "devcontainer-mount-override-*.json")
	if err != nil {
		return "", fmt.Errorf("failed to create mount override config: %w", err)
	}

	if _, err := tmpFile.Write(configJSON); err != nil {
		_ = tmpFile.Close()
		os.Remove(tmpFile.Name())
		return "", fmt.Errorf("failed to write mount override config: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		os.Remove(tmpFile.Name())
		return "", fmt.Errorf("failed to finalize mount override config: %w", err)
	}

	slog.Info("Wrote mount override config", "path", tmpFile.Name(), "volume", volumeName, "workspaceFolder", "/workspaces/"+repoDirName, "cacheFrom", cacheFrom)
	return tmpFile.Name(), nil
}

// runDevcontainerWithDefault writes a default devcontainer config and runs devcontainer up
// with --override-config and optional --additional-features.
func runDevcontainerWithDefault(ctx context.Context, cfg *config.Config, volumeName, credHelperHostPath string) (bool, error) {
	configPath, err := writeDefaultDevcontainerConfig(cfg, volumeName, credHelperHostPath)
	if err != nil {
		return false, fmt.Errorf("failed to write default devcontainer config: %w", err)
	}
	slog.Info("Using default devcontainer config", "configPath", configPath, "image", cfg.DefaultDevcontainerImage)

	args := devcontainerUpArgs(cfg, configPath, "") // fallback uses default config, not named
	if cfg.AdditionalFeatures != "" {
		slog.Info("Injecting additional devcontainer features", "features", cfg.AdditionalFeatures)
		args = append(args, "--additional-features", cfg.AdditionalFeatures)
	}

	cmd := exec.CommandContext(ctx, "devcontainer", args...)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return false, fmt.Errorf("devcontainer up failed: %w: %s", err, strings.TrimSpace(string(output)))
	}

	return true, nil
}

// runLightweightDevcontainerWithDefault starts the fallback image without
// injecting devcontainer Features. Lightweight mode is meant to avoid a Docker
// build; Features force devcontainer CLI to build an extended image.
func runLightweightDevcontainerWithDefault(ctx context.Context, cfg *config.Config, volumeName, credHelperHostPath string) (bool, error) {
	configPath, err := writeDefaultDevcontainerConfigForMode(cfg, volumeName, credHelperHostPath, false)
	if err != nil {
		return false, fmt.Errorf("failed to write lightweight devcontainer config: %w", err)
	}
	slog.Info("Using lightweight default devcontainer config", "configPath", configPath, "image", cfg.DefaultDevcontainerImage)

	args := devcontainerUpArgs(cfg, configPath, "")
	cmd := exec.CommandContext(ctx, "devcontainer", args...)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return false, fmt.Errorf("devcontainer up failed: %w: %s", err, strings.TrimSpace(string(output)))
	}

	return true, nil
}

// removeStaleContainers finds and removes any containers (running or stopped)
// matching the workspace label. This is used before the fallback devcontainer
// build to ensure a clean slate — without it, devcontainer up may reuse a
// broken container from a failed first attempt.
func removeStaleContainers(ctx context.Context, cfg *config.Config) {
	filter := fmt.Sprintf("label=%s=%s", cfg.ContainerLabelKey, cfg.ContainerLabelValue)
	// Use -a to find containers in ANY state (running, stopped, created, exited).
	cmd := exec.CommandContext(ctx, "docker", "ps", "-aq", "--filter", filter)
	output, err := cmd.Output()
	if err != nil {
		slog.Warn("Failed to list stale containers for cleanup", "error", err)
		return
	}

	containers := strings.Fields(string(output))
	for _, id := range containers {
		slog.Info("Removing stale container before fallback", "containerID", id)
		rmCmd := exec.CommandContext(ctx, "docker", "rm", "-f", id)
		if rmOutput, rmErr := rmCmd.CombinedOutput(); rmErr != nil {
			slog.Warn("Failed to remove stale container", "containerID", id, "error", rmErr, "output", strings.TrimSpace(string(rmOutput)))
		}
	}
}

// writeDefaultDevcontainerConfig writes a default devcontainer.json to the configured
// path (DefaultDevcontainerConfigPath) and returns the path. The config uses the image
// specified by DefaultDevcontainerImage. This is only used when a repo has no devcontainer
// config of its own.
//
// When volumeName is non-empty, the config includes workspaceMount and workspaceFolder
// to replace the default bind mount with a named Docker volume.
//
// The remoteUser field is only included when DefaultDevcontainerRemoteUser is explicitly
// set. When omitted, the container runs as the image's default USER (e.g., "vscode" for
// Microsoft devcontainer images), which is the correct behavior for most images.
func writeDefaultDevcontainerConfig(cfg *config.Config, volumeName, credHelperHostPath string) (string, error) {
	return writeDefaultDevcontainerConfigForMode(cfg, volumeName, credHelperHostPath, true)
}

func writeDefaultDevcontainerConfigForMode(cfg *config.Config, volumeName, credHelperHostPath string, includeDefaultFeatures bool) (string, error) {
	configPath := cfg.DefaultDevcontainerConfigPath
	if configPath == "" {
		configPath = config.DefaultDevcontainerConfigPath
	}

	// Create parent directory if needed
	if err := os.MkdirAll(filepath.Dir(configPath), 0o755); err != nil {
		return "", fmt.Errorf("failed to create config directory: %w", err)
	}

	image := cfg.DefaultDevcontainerImage
	if image == "" {
		image = config.DefaultDevcontainerImage
	}

	remoteUserLine := ""
	if user := strings.TrimSpace(cfg.DefaultDevcontainerRemoteUser); user != "" {
		remoteUserLine = fmt.Sprintf(",\n  \"remoteUser\": %q", user)
	}

	// When using a named volume, inject workspaceMount and workspaceFolder to
	// replace the default bind mount. The devcontainer CLI's --mount flag only
	// adds supplementary mounts; workspaceMount in the config is the correct way
	// to override the default workspace mount.
	mountLines := ""
	if volumeName != "" {
		repoDirName := config.DeriveRepoDirName(cfg.Repository)
		if repoDirName == "" {
			repoDirName = filepath.Base(cfg.WorkspaceDir)
		}
		mountLines = fmt.Sprintf(",\n  \"workspaceMount\": \"source=%s,target=/workspaces,type=volume\",\n  \"workspaceFolder\": \"/workspaces/%s\"", volumeName, repoDirName)
	}

	// When a credential helper host path is provided, add a bind mount and
	// containerEnv so the helper is available during devcontainer lifecycle hooks.
	credLines := ""
	if credHelperHostPath != "" {
		credLines = fmt.Sprintf(",\n  \"mounts\": [\"%s\"],\n  \"containerEnv\": {\n    \"GIT_CONFIG_COUNT\": \"2\",\n    \"GIT_CONFIG_KEY_0\": \"credential.helper\",\n    \"GIT_CONFIG_VALUE_0\": \"%s\",\n    \"GIT_CONFIG_KEY_1\": \"credential.useHttpPath\",\n    \"GIT_CONFIG_VALUE_1\": \"true\"\n  }", credentialHelperMountEntry(credHelperHostPath), credentialHelperContainerPath)
	}

	featuresLine := ""
	if includeDefaultFeatures {
		featuresLine = `,
  "features": {
    "ghcr.io/devcontainers/features/git:1": {},
    "ghcr.io/devcontainers/features/github-cli:1": {}
  }`
	}

	updateRemoteUserUIDLine := ""
	if !includeDefaultFeatures {
		updateRemoteUserUIDLine = `,
  "updateRemoteUserUID": false`
	}

	configJSON := fmt.Sprintf(`{
  "name": "Default Workspace",
  "image": %q,
  "privileged": true%s%s%s%s%s
}
`, image, featuresLine, updateRemoteUserUIDLine, remoteUserLine, mountLines, credLines)

	if err := os.WriteFile(configPath, []byte(configJSON), 0o644); err != nil {
		return "", fmt.Errorf("failed to write default config: %w", err)
	}

	return configPath, nil
}

// hasDevcontainerConfig checks whether the workspace directory contains a devcontainer
// configuration. It checks (in order):
//  1. .devcontainer/devcontainer.json (standard default)
//  2. .devcontainer.json (root-level shorthand)
//  3. .devcontainer/*/devcontainer.json (named subdirectory configs)
//
// When present, we skip --additional-features to avoid conflicts with the repo's own setup.
func hasDevcontainerConfig(workspaceDir string) bool {
	candidates := []string{
		filepath.Join(workspaceDir, devcontainerDirname, devcontainerFilename),
		filepath.Join(workspaceDir, ".devcontainer.json"),
	}
	for _, path := range candidates {
		if _, err := os.Stat(path); err == nil {
			slog.Info("Found devcontainer config", "path", path)
			return true
		}
	}
	// Check for named subdirectory configs (.devcontainer/*/devcontainer.json)
	devcontainerDir := filepath.Join(workspaceDir, devcontainerDirname)
	entries, err := os.ReadDir(devcontainerDir)
	if err == nil {
		for _, entry := range entries {
			if entry.IsDir() {
				subConfig := filepath.Join(devcontainerDir, entry.Name(), devcontainerFilename)
				if _, statErr := os.Stat(subConfig); statErr == nil {
					slog.Info("Found named devcontainer config", "path", subConfig)
					return true
				}
			}
		}
	}
	return false
}

// waitForCommand polls until the given command is available in PATH or ctx is cancelled.
func waitForCommand(ctx context.Context, name string) error {
	if _, err := exec.LookPath(name); err == nil {
		return nil // Already available
	}

	slog.Info("Waiting for command to be installed (cloud-init may still be running)", "command", name)
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()

	logged := time.Now()
	for {
		select {
		case <-ctx.Done():
			return fmt.Errorf("context cancelled while waiting for %q: %w", name, ctx.Err())
		case <-ticker.C:
			if _, err := exec.LookPath(name); err == nil {
				slog.Info("Command is now available", "command", name)
				return nil
			}
			if time.Since(logged) >= 30*time.Second {
				slog.Info("Still waiting for command to be installed", "command", name)
				logged = time.Now()
			}
		}
	}
}

// ensureGitHubCLI checks whether the gh CLI is available inside the devcontainer.
// If it isn't (common for repos with custom devcontainer configs that don't include
// the github-cli feature), it installs gh via the official install script.
// This is non-fatal — if installation fails the workspace still works, just without gh.
func ensureGitHubCLI(ctx context.Context, cfg *config.Config) error {
	if cfg.Repository == "" {
		return nil
	}
	if !gitrepo.IsGitHubRepo(cfg.Repository) {
		return nil
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		return fmt.Errorf("failed to locate devcontainer for gh CLI check: %w", err)
	}

	// Check if gh is already available
	checkCmd := exec.CommandContext(ctx, "docker", "exec", containerID, "which", "gh")
	if err := checkCmd.Run(); err == nil {
		slog.Info("gh CLI already available in devcontainer", "containerID", containerID)
		return nil
	}

	slog.Info("gh CLI not found in devcontainer, installing", "containerID", containerID)

	// Install gh using the official method: add the apt repo and install.
	// This works on Debian/Ubuntu-based images (the vast majority of devcontainers).
	// For Alpine or other distros, we fall back to a direct binary download.
	installScript := `set -e
cleanup_github_cli_apt() {
  rm -f /etc/apt/sources.list.d/github-cli.list /etc/apt/keyrings/githubcli-archive-keyring.gpg
}
trap 'status=$?; if [ "$status" -ne 0 ]; then cleanup_github_cli_apt; fi; exit "$status"' EXIT
# Try apt-based install first (Debian/Ubuntu)
if command -v apt-get >/dev/null 2>&1; then
  cleanup_github_cli_apt
  (type -p wget >/dev/null || (apt-get update && apt-get install -y wget)) && \
  mkdir -p -m 755 /etc/apt/keyrings && \
  wget -qO- https://cli.github.com/packages/githubcli-archive-keyring.gpg | tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null && \
  chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg && \
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | tee /etc/apt/sources.list.d/github-cli.list > /dev/null && \
  apt-get update && apt-get install -y gh
# Try apk (Alpine)
elif command -v apk >/dev/null 2>&1; then
  apk add --no-cache github-cli
else
  echo "Unsupported package manager, skipping gh CLI install" >&2
  exit 0
fi
`
	installCmd := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "sh", "-c", installScript)
	output, err := installCmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("failed to install gh CLI in devcontainer: %w: %s", err, strings.TrimSpace(string(output)))
	}

	slog.Info("gh CLI installed in devcontainer", "containerID", containerID)
	return nil
}

func ensureGitCredentialHelper(ctx context.Context, cfg *config.Config) error {
	if cfg.Repository == "" {
		return nil
	}
	if !needsCredentialHelperForConfig(cfg) {
		slog.Info("Repository does not need credential helper, skipping setup", "repository", cfg.Repository)
		return nil
	}
	if cfg.CallbackToken == "" {
		return errors.New("callback token is required for git credential helper setup")
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		return fmt.Errorf("failed to locate devcontainer for credential helper setup: %w", err)
	}

	if cfg.InternalGitURL != "" && cfg.ContainerWorkDir != "" {
		gitrepo.ConfigureInternalRemoteWith(cfg.InternalGitURL, func(args ...string) (string, error) {
			cmd := []string{"exec"}
			if cfg.ContainerUser != "" {
				cmd = append(cmd, "--user", cfg.ContainerUser)
			}
			cmd = append(cmd, "--workdir", cfg.ContainerWorkDir, containerID, "git")
			out, err := exec.CommandContext(ctx, "/usr/bin/docker", append(cmd, args...)...).Output()
			return string(out), err
		})
	}

	// The host helper is the canonical carrier of the workspace's exchange
	// bearer, so the in-container copy installed below embeds the same bearer
	// as any bind-mounted copy. Preparing it here also installs the digest
	// before git is configured to call the helper.
	_, script, _, err := writeCredentialHelperToHost(cfg)
	if err != nil {
		return fmt.Errorf("failed to prepare git credential helper: %w", err)
	}

	// If the container already carries a helper whose bearer the digest still
	// accepts (normally the bind mount set up before devcontainer up), keep it:
	// docker cp cannot overwrite a bind-mounted file ("device or resource
	// busy"), and the GIT_CONFIG env vars are already set via containerEnv. A
	// helper whose bearer is missing or stale (copied in by an earlier agent
	// build, or by an attempt whose digest was since replaced) is reinstalled.
	installPath := credentialHelperContainerPath
	if inContainerHelperAccepted(ctx, cfg, containerID, installPath) {
		slog.Info("Git credential helper already present with a current exchange bearer, skipping post-build copy", "containerID", containerID)
		// Still configure git to use the helper (belt-and-suspenders with containerEnv)
		// and install the gh wrapper.
		if err := configureGitCredentialHelper(ctx, containerID, installPath); err != nil {
			return err
		}
		slog.Info("Configured git credential helper in devcontainer", "containerID", containerID)
		if gitrepo.IsGitHubRepo(cfg.Repository) {
			if err := installGhWrapper(ctx, cfg, containerID); err != nil {
				slog.Warn("gh wrapper install failed (non-fatal)", "error", err)
			}
		}
		return nil
	}

	tempFile, err := os.CreateTemp("", "git-credential-sam-*")
	if err != nil {
		return fmt.Errorf("failed to create temporary credential helper script: %w", err)
	}
	tempPath := tempFile.Name()
	defer os.Remove(tempPath)

	if _, err := tempFile.WriteString(script); err != nil {
		_ = tempFile.Close()
		return fmt.Errorf("failed to write temporary credential helper script: %w", err)
	}
	if err := tempFile.Close(); err != nil {
		return fmt.Errorf("failed to finalize temporary credential helper script: %w", err)
	}

	if err := os.Chmod(tempPath, 0o755); err != nil {
		return fmt.Errorf("failed to chmod temporary credential helper script: %w", err)
	}

	cmd := exec.CommandContext(ctx, "docker", "cp", tempPath, containerID+":"+installPath)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to copy credential helper into devcontainer: %w: %s", err, strings.TrimSpace(string(output)))
	}

	// Use -u root because the container's default user (e.g. "node") may not have
	// write permissions to /usr/local/bin/.
	cmd = exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "chmod", "0755", installPath)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to chmod credential helper in devcontainer: %w: %s", err, strings.TrimSpace(string(output)))
	}

	if err := configureGitCredentialHelper(ctx, containerID, installPath); err != nil {
		return err
	}

	slog.Info("Configured git credential helper in devcontainer", "containerID", containerID)

	// Install gh wrapper script that refreshes GH_TOKEN before every gh invocation.
	// This ensures gh CLI works even for sessions longer than 1 hour when the
	// initial GH_TOKEN has expired. The wrapper fetches a fresh token from the
	// git credential helper (which calls back to the VM agent for a new token).
	if gitrepo.IsGitHubRepo(cfg.Repository) {
		if err := installGhWrapper(ctx, cfg, containerID); err != nil {
			// Non-fatal: git clone/fetch still use the credential helper. Direct gh
			// invocations may lack GH_TOKEN until shell startup fallback runs.
			slog.Warn("gh wrapper install failed (non-fatal)", "error", err)
		}
	}
	return nil
}

// readInContainerHelper returns the content of the helper installed in the
// container, or ok=false when there is none. It is a variable so tests can
// model a container's helper without Docker.
var readInContainerHelper = func(ctx context.Context, containerID, installPath string) (string, bool) {
	out, err := exec.CommandContext(ctx, container.DockerCLIPath(), "exec", containerID, "cat", installPath).Output()
	if err != nil {
		return "", false
	}
	return string(out), true
}

// inContainerHelperAccepted reports whether the container's helper presents a
// bearer the workspace's digest accepts.
func inContainerHelperAccepted(ctx context.Context, cfg *config.Config, containerID, installPath string) bool {
	content, ok := readInContainerHelper(ctx, containerID, installPath)
	if !ok {
		return false
	}
	if ValidateGitCredentialExchange(cfg.WorkspaceID, ExchangeTokenFromHelperScript(content)) {
		return true
	}
	slog.Warn("Git credential helper in devcontainer has no current exchange bearer; reinstalling",
		"workspaceID", cfg.WorkspaceID, "containerID", containerID)
	return false
}

// GhWrapperScript is the wrapper installed over gh. Inside an exec_with_secrets
// job with GitHub access, the job's git settings answer `git credential fill`
// with the token minted for that job.
func GhWrapperScript(ghRealPath string) string {
	return fmt.Sprintf(`#!/bin/sh
# gh wrapper — refreshes GH_TOKEN from git credential helper before each invocation.
# This ensures gh CLI works for sessions longer than 1 hour.
_token=$(printf 'protocol=https\nhost=github.com\n\n' | git credential fill 2>/dev/null | sed -n 's/^password=//p')
if [ -n "$_token" ]; then
  export GH_TOKEN="$_token"
fi
exec "%s" "$@"
`, ghRealPath)
}

// installGhWrapper moves the real gh binary to gh.real and installs a wrapper
// script that refreshes GH_TOKEN via git credential fill before every invocation.
func installGhWrapper(ctx context.Context, cfg *config.Config, containerID string) error {
	// Find where gh is installed
	whichCmd := exec.CommandContext(ctx, "docker", "exec", containerID, "which", "gh")
	whichOutput, err := whichCmd.Output()
	if err != nil {
		return fmt.Errorf("gh not found in container: %w", err)
	}
	ghPath := strings.TrimSpace(string(whichOutput))
	if ghPath == "" {
		return fmt.Errorf("gh path is empty")
	}
	ghRealPath := ghPath + ".real"

	// Check if wrapper is already installed (gh.real exists)
	checkCmd := exec.CommandContext(ctx, "docker", "exec", containerID, "test", "-f", ghRealPath)
	if checkCmd.Run() == nil {
		slog.Info("gh wrapper already installed", "containerID", containerID)
		return nil
	}

	// Move real gh to gh.real
	moveCmd := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "mv", ghPath, ghRealPath)
	if output, err := moveCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to move gh to gh.real: %w: %s", err, strings.TrimSpace(string(output)))
	}

	// Write wrapper script
	wrapperScript := GhWrapperScript(ghRealPath)

	writeCmd := exec.CommandContext(ctx, "docker", "exec", "-u", "root", "-i", containerID, "sh", "-c",
		fmt.Sprintf("cat > %s && chmod 0755 %s", ghPath, ghPath))
	writeCmd.Stdin = strings.NewReader(wrapperScript)
	if output, err := writeCmd.CombinedOutput(); err != nil {
		// Restore original gh on failure
		restoreCmd := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "mv", ghRealPath, ghPath)
		_ = restoreCmd.Run()
		return fmt.Errorf("failed to write gh wrapper script: %w: %s", err, strings.TrimSpace(string(output)))
	}

	slog.Info("gh wrapper installed", "containerID", containerID, "ghPath", ghPath, "ghRealPath", ghRealPath)
	return nil
}

func renderGitCredentialHelperScript(cfg *config.Config, exchangeToken string) (string, error) {
	if cfg == nil {
		return "", errors.New("nil config")
	}
	if cfg.CallbackToken == "" {
		return "", errors.New("callback token is empty")
	}
	if cfg.Port <= 0 {
		return "", fmt.Errorf("invalid VM agent port: %d", cfg.Port)
	}
	exchangeToken = strings.TrimSpace(exchangeToken)
	if exchangeToken == "" {
		return "", errors.New("git credential exchange token is empty")
	}
	// The exchange bearer is validated per workspace, so a helper that cannot
	// name its workspace could never authenticate.
	workspaceID := strings.TrimSpace(cfg.WorkspaceID)
	if workspaceID == "" {
		return "", errors.New("workspace id is empty")
	}
	credentialTimeout := cfg.GitCredentialTimeout
	if credentialTimeout == 0 {
		credentialTimeout = config.DefaultGitCredentialTimeout
	}
	if credentialTimeout < 0 {
		return "", fmt.Errorf("invalid git credential timeout: %s", cfg.GitCredentialTimeout)
	}
	credentialTimeoutSeconds := strconv.FormatFloat(credentialTimeout.Seconds(), 'f', -1, 64)

	query := "?workspaceId=" + url.QueryEscape(workspaceID)
	// Hostnames are case-insensitive; normalize once here and lowercase the
	// requested host in the shell so the comparison cannot fail on casing.
	allowedGitLabHost := strings.ToLower(strings.TrimSpace(cfg.RepositoryHost))
	// Hosted Artifacts authority checks have one owner: the authenticated local
	// exchange validates both the workspace binding and the resolved credential.
	// Forward the raw host rather than duplicating Go's port parser in POSIX sh.
	delegateHostedArtifacts := isBoundHostedArtifactsHost(cfg, cfg.RepositoryHost) || cfg.InternalGitURL != ""

	// When TLS is enabled on the VM agent, the credential helper must use https://
	// with -k (skip cert verification) because the TLS cert is issued for the
	// external domain (e.g. ws-*.example.com), not for internal Docker addresses
	// like host.docker.internal or 172.17.0.1. The helper carries only a dedicated
	// exchange bearer; the VM agent keeps the broader workspace callback token in
	// memory and uses it for the control-plane token exchange.
	scheme := "http"
	curlTLSFlag := ""
	if cfg.TLSEnabled {
		scheme = "https"
		curlTLSFlag = " -k"
	}

	return fmt.Sprintf(`#!/bin/sh
set -eu

action="${1:-get}"
if [ "$action" != "get" ]; then
  exit 0
fi

requested_host=""
requested_path=""
requested_protocol=""
while IFS= read -r line; do
  [ -z "$line" ] && break
  case "$line" in
    host=*) requested_host="${line#host=}" ;;
    path=*) requested_path="${line#path=}" ;;
    protocol=*) requested_protocol="${line#protocol=}" ;;
  esac
done

delegate_host_filter=%t
if [ "$delegate_host_filter" = true ]; then
  [ "$requested_protocol" = https ] || exit 0
else
case "$requested_host" in
  ""|github.com|api.github.com|artifacts.cloudflare.net|*.artifacts.cloudflare.net) ;;
  *)
    allowed_gitlab_host=%s
    requested_host_lower=$(printf '%%s' "$requested_host" | tr '[:upper:]' '[:lower:]')
    if [ -z "$allowed_gitlab_host" ] || [ "$requested_host_lower" != "$allowed_gitlab_host" ]; then
      exit 0
    fi
    ;;
esac
fi

credential_query="%s"
exchange_token=%s
url_encode_query_value() {
  printf '%%s' "$1" | sed 's/%%/%%25/g; s/&/%%26/g; s/=/%%3D/g; s/?/%%3F/g; s/#/%%23/g; s/+/%%2B/g; s/ /%%20/g'
}
encoded_protocol=$(url_encode_query_value "$requested_protocol")
credential_query="${credential_query}&protocol=${encoded_protocol}"
if [ -n "$requested_host" ]; then
  encoded_host=$(url_encode_query_value "$requested_host")
  if [ -n "$credential_query" ]; then
    credential_query="${credential_query}&host=${encoded_host}"
  else
    credential_query="?host=${encoded_host}"
  fi
fi
if [ -n "$requested_path" ]; then
  encoded_path=$(url_encode_query_value "$requested_path")
  if [ -n "$credential_query" ]; then
    credential_query="${credential_query}&path=${encoded_path}"
  else
    credential_query="?path=${encoded_path}"
  fi
fi

resolve_gateway() {
  ip route 2>/dev/null | awk '/default/ {print $3; exit}'
}

request_credentials() {
  target="$1"
  curl -fsS --max-time %s%s \
    -H "Authorization: Bearer ${exchange_token}" \
    "%s://${target}:%d/git-credential${credential_query}"
}

gateway="$(resolve_gateway || true)"
for target in host.docker.internal "$gateway" 172.17.0.1; do
  [ -n "$target" ] || continue
  if request_credentials "$target" 2>/dev/null; then
    exit 0
  fi
done

exit 0
`, delegateHostedArtifacts, shellSingleQuote(allowedGitLabHost), query, shellSingleQuote(exchangeToken), credentialTimeoutSeconds, curlTLSFlag, scheme, cfg.Port), nil
}

// sanitizeWorkspaceID strips characters that are not alphanumeric or hyphens
// to prevent path-traversal attacks when constructing host-side file paths.
func sanitizeWorkspaceID(id string) string {
	var b strings.Builder
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// credentialHelperHostPath returns the host-side path where the credential helper
// script is written before devcontainer up. The path uses a sanitized workspace ID
// to prevent path traversal.
func credentialHelperHostPath(workspaceID string) string {
	return "/tmp/git-credential-sam-" + sanitizeWorkspaceID(workspaceID)
}

// credentialHelperContainerPath is the path inside the container where the
// credential helper is bind-mounted (and also installed post-build).
const credentialHelperContainerPath = "/usr/local/bin/git-credential-sam"

// writeCredentialHelperToHost renders the git credential helper script and writes
// it to the VM host BEFORE devcontainer up. This allows the script to be
// bind-mounted into the container so that devcontainer lifecycle hooks
// (postCreateCommand, postStartCommand, etc.) can authenticate to private repos.
//
// The host file is also the canonical carrier of the workspace's exchange
// bearer: a reprovision reuses the bearer it holds (ResolveGitCredentialExchangeToken)
// and leaves the file untouched when nothing changed, so a running container's
// bind-mounted helper keeps working. minted reports whether this call created a
// new bearer, which is what decides whether a failed attempt may clean up.
//
// Returns the host path and rendered script, or empty strings if skipped.
func writeCredentialHelperToHost(cfg *config.Config) (hostPath, script string, minted bool, err error) {
	if !needsCredentialHelperForConfig(cfg) {
		slog.Info("Repository does not need credential helper, skipping host-side write", "repository", cfg.Repository)
		return "", "", false, nil
	}
	if cfg.CallbackToken == "" {
		return "", "", false, errors.New("callback token is required for credential helper")
	}
	if cfg.Port <= 0 {
		return "", "", false, fmt.Errorf("invalid VM agent port: %d", cfg.Port)
	}
	if strings.TrimSpace(cfg.WorkspaceID) == "" {
		return "", "", false, errors.New("workspace id is required for credential helper")
	}

	hostPath = credentialHelperHostPath(cfg.WorkspaceID)
	exchangeToken, reused, err := ResolveGitCredentialExchangeToken(cfg.WorkspaceID, hostPath)
	if err != nil {
		return "", "", false, fmt.Errorf("failed to prepare git credential exchange: %w", err)
	}

	script, err = renderGitCredentialHelperScript(cfg, exchangeToken)
	if err != nil {
		return "", "", false, fmt.Errorf("failed to render credential helper script: %w", err)
	}

	if reused {
		if current, readErr := os.ReadFile(hostPath); readErr == nil && string(current) == script {
			slog.Info("Credential helper on host is current; reusing it", "path", hostPath, "workspaceID", cfg.WorkspaceID)
			return hostPath, script, false, nil
		}
	}
	if reused {
		// Same bearer, changed helper: replace the file so a running container
		// keeps its old inode, which still carries the valid bearer.
		if err := writeCredentialHelperScriptAtomically(hostPath, script); err != nil {
			return "", "", false, err
		}
	} else if err := writeMintedCredentialHelper(hostPath, script); err != nil {
		return "", "", false, err
	}
	if !reused {
		if err := InstallGitCredentialExchange(cfg.WorkspaceID, exchangeToken); err != nil {
			// Keep the helper: a running container's bind mount may already pin the
			// inode just rewritten with this bearer, and the next attempt reinstalls
			// the digest from it (ResolveGitCredentialExchangeToken's lost-digest path).
			return "", "", false, fmt.Errorf("failed to install git credential exchange: %w", err)
		}
	}

	slog.Info("Wrote credential helper to host", "path", hostPath, "workspaceID", cfg.WorkspaceID, "exchangeTokenReused", reused)
	return hostPath, script, !reused, nil
}

// findRunningDevcontainerForCleanup is the container lookup used before a failed
// provisioning attempt removes credential files. It is a variable so tests can
// model a running container without Docker.
var findRunningDevcontainerForCleanup = findDevcontainerID

// credentialHelperCleanupLookupTimeout bounds the container lookup a failed
// attempt runs before cleanup. The attempt's own context has often expired by
// then (a bootstrap timeout is a common failure), so the lookup cannot use it.
const credentialHelperCleanupLookupTimeout = 10 * time.Second

// cleanupCredentialHelperAfterFailedPrepare removes the host helper and exchange
// digest that a failed provisioning attempt created, but only when no running
// container can be presenting them. A reused bearer belongs to a container that
// outlived an earlier attempt; deleting its digest would revoke git auth under
// a workspace that is still running, and its bind mount cannot be refreshed in
// place. Lookup errors other than "not running" keep the files: workspace
// deletion (RemoveCredentialHelperFromHost) still removes them.
func cleanupCredentialHelperAfterFailedPrepare(cfg *config.Config, minted bool) {
	if cfg == nil || strings.TrimSpace(cfg.WorkspaceID) == "" {
		return
	}
	if !minted {
		slog.Info("Keeping reused git credential exchange after failed provisioning", "workspaceID", cfg.WorkspaceID)
		return
	}
	lookupCtx, cancel := context.WithTimeout(context.Background(), credentialHelperCleanupLookupTimeout)
	defer cancel()
	if _, err := findRunningDevcontainerForCleanup(lookupCtx, cfg); err == nil ||
		!errors.Is(err, container.ErrNoRunningDevcontainer) {
		slog.Warn("Keeping git credential exchange after failed provisioning: a devcontainer may be running",
			"workspaceID", cfg.WorkspaceID, "lookupError", err)
		return
	}
	if err := RemoveCredentialHelperFromHost(cfg.WorkspaceID); err != nil {
		slog.Warn("Failed to remove credential helper after failed provisioning", "workspaceID", cfg.WorkspaceID, "error", err)
	}
}

// writeMintedCredentialHelper writes a helper carrying a newly minted bearer.
// An existing regular file is rewritten in place rather than replaced: a
// running container's single-file bind mount is pinned to that inode, and the
// bearer it holds is no longer accepted, so only an in-place write can repair
// it. (A replaced file would leave the container on the old inode, and docker
// cp cannot write through a read-only bind mount.)
func writeMintedCredentialHelper(hostPath, script string) error {
	info, err := os.Lstat(hostPath)
	if os.IsNotExist(err) {
		return writeCredentialHelperScriptAtomically(hostPath, script)
	}
	if err != nil {
		return fmt.Errorf("failed to inspect credential helper on host: %w", err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("refusing to replace non-regular credential helper path %s", hostPath)
	}
	if !ownedByCurrentUser(info) {
		// Not a helper this agent wrote, so no container of ours pins it.
		return writeCredentialHelperScriptAtomically(hostPath, script)
	}
	f, err := os.OpenFile(hostPath, os.O_WRONLY|os.O_TRUNC|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return fmt.Errorf("failed to open credential helper on host: %w", err)
	}
	if _, err := f.WriteString(script); err != nil {
		_ = f.Close()
		return fmt.Errorf("failed to rewrite credential helper on host: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("failed to finalize credential helper on host: %w", err)
	}
	// 0o755 is intentional: the devcontainer user must execute the bind-mounted helper.
	if err := os.Chmod(hostPath, 0o755); err != nil { // NOSONAR
		return fmt.Errorf("failed to chmod credential helper on host: %w", err)
	}
	return nil
}

func writeCredentialHelperScriptAtomically(hostPath, script string) error {
	if info, err := os.Lstat(hostPath); err == nil {
		if !info.Mode().IsRegular() {
			return fmt.Errorf("refusing to replace non-regular credential helper path %s", hostPath)
		}
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("failed to inspect credential helper on host: %w", err)
	}

	tempFile, err := os.CreateTemp("/tmp", "git-credential-sam-write-*")
	if err != nil {
		return fmt.Errorf("failed to create temporary credential helper on host: %w", err)
	}
	tempPath := tempFile.Name()
	cleanupTemp := true
	defer func() {
		if cleanupTemp {
			os.Remove(tempPath)
		}
	}()

	if _, err := tempFile.WriteString(script); err != nil {
		_ = tempFile.Close()
		return fmt.Errorf("failed to write temporary credential helper on host: %w", err)
	}
	if err := tempFile.Close(); err != nil {
		return fmt.Errorf("failed to finalize temporary credential helper on host: %w", err)
	}
	// 0o755 is intentional: the devcontainer user must execute the bind-mounted helper.
	if err := os.Chmod(tempPath, 0o755); err != nil { // NOSONAR
		return fmt.Errorf("failed to chmod temporary credential helper on host: %w", err)
	}
	if err := os.Rename(tempPath, hostPath); err != nil {
		return fmt.Errorf("failed to install credential helper on host: %w", err)
	}
	cleanupTemp = false
	return nil
}

// RemoveCredentialHelperFromHost removes the host-side credential helper script.
// This is called during workspace deletion to clean up.
func RemoveCredentialHelperFromHost(workspaceID string) error {
	hostPath := credentialHelperHostPath(workspaceID)
	var removeErrors []error
	if err := os.Remove(hostPath); err != nil && !os.IsNotExist(err) {
		removeErrors = append(removeErrors, fmt.Errorf("failed to remove workspace credential helper: %w", err))
	}
	if err := removeGitCredentialExchange(workspaceID); err != nil {
		removeErrors = append(removeErrors, err)
	}
	return errors.Join(removeErrors...)
}

// credentialHelperMountEntry returns the Docker bind mount string for mounting
// the host-side credential helper into the container.
func credentialHelperMountEntry(hostPath string) string {
	return fmt.Sprintf("source=%s,target=%s,type=bind,readonly", hostPath, credentialHelperContainerPath)
}

// credentialHelperContainerEnv returns the containerEnv entries that configure
// git to use the credential helper via GIT_CONFIG_* environment variables.
// These are set as containerEnv so they are available from the first lifecycle hook.
//
// Known limitation: if the repo's devcontainer.json already sets GIT_CONFIG_COUNT,
// these values will collide. See tasks/backlog/2026-03-31-git-config-count-collision.md.
func credentialHelperContainerEnv() map[string]string {
	return map[string]string{
		"GIT_CONFIG_COUNT":   "2",
		"GIT_CONFIG_KEY_0":   "credential.helper",
		"GIT_CONFIG_VALUE_0": credentialHelperContainerPath,
		"GIT_CONFIG_KEY_1":   "credential.useHttpPath",
		"GIT_CONFIG_VALUE_1": "true",
	}
}

// writeCredentialOverrideConfig writes a minimal devcontainer override config that
// only adds the credential helper bind mount and containerEnv. This is used when
// the repo has its own devcontainer config but no volume mount override is needed.
// When cacheFrom is non-empty, it is included as a cacheFrom source.
func writeCredentialOverrideConfig(credHelperHostPath, cacheFrom string) (string, error) {
	if credHelperHostPath == "" && cacheFrom == "" {
		return "", nil
	}

	overrideCfg := map[string]interface{}{}

	if credHelperHostPath != "" {
		overrideCfg["mounts"] = []string{credentialHelperMountEntry(credHelperHostPath)}
		overrideCfg["containerEnv"] = credentialHelperContainerEnv()
	}

	if cacheFrom != "" {
		overrideCfg["cacheFrom"] = []string{cacheFrom}
	}

	configJSON, err := json.MarshalIndent(overrideCfg, "", "  ")
	if err != nil {
		return "", fmt.Errorf("failed to marshal credential override config: %w", err)
	}
	configJSON = append(configJSON, '\n')

	tmpFile, err := os.CreateTemp("", "devcontainer-cred-override-*.json")
	if err != nil {
		return "", fmt.Errorf("failed to create credential override config: %w", err)
	}

	if _, err := tmpFile.Write(configJSON); err != nil {
		_ = tmpFile.Close()
		os.Remove(tmpFile.Name())
		return "", fmt.Errorf("failed to write credential override config: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		os.Remove(tmpFile.Name())
		return "", fmt.Errorf("failed to finalize credential override config: %w", err)
	}

	slog.Info("Wrote credential override config", "path", tmpFile.Name(), "cacheFrom", cacheFrom)
	return tmpFile.Name(), nil
}

// writeCacheOnlyOverrideConfig writes a minimal devcontainer override config that
// only includes a cacheFrom source. Used when no volume or credential override is needed.
func writeCacheOnlyOverrideConfig(cacheFrom string) (string, error) {
	overrideCfg := map[string]interface{}{
		"cacheFrom": []string{cacheFrom},
	}

	configJSON, err := json.MarshalIndent(overrideCfg, "", "  ")
	if err != nil {
		return "", fmt.Errorf("failed to marshal cache override config: %w", err)
	}
	configJSON = append(configJSON, '\n')

	tmpFile, err := os.CreateTemp("", "devcontainer-cache-override-*.json")
	if err != nil {
		return "", fmt.Errorf("failed to create cache override config: %w", err)
	}

	if _, err := tmpFile.Write(configJSON); err != nil {
		_ = tmpFile.Close()
		os.Remove(tmpFile.Name())
		return "", fmt.Errorf("failed to write cache override config: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		os.Remove(tmpFile.Name())
		return "", fmt.Errorf("failed to finalize cache override config: %w", err)
	}

	slog.Info("Wrote cache-only override config", "path", tmpFile.Name(), "cacheFrom", cacheFrom)
	return tmpFile.Name(), nil
}

func findDevcontainerID(ctx context.Context, cfg *config.Config) (string, error) {
	return container.FindContainerByLabel(ctx, cfg.ContainerLabelKey, cfg.ContainerLabelValue)
}

func configureGitCredentialHelper(ctx context.Context, containerID, helperPath string) error {
	if err := configureSystemGit(ctx, containerID, "credential.helper", helperPath, "git credential helper"); err != nil {
		return err
	}
	return configureSystemGit(ctx, containerID, "credential.useHttpPath", "true", "git credential useHttpPath")
}

func configureSystemGit(ctx context.Context, containerID, key, value, label string) error {
	// Reject values that start with "-" so they cannot be misinterpreted as
	// git flags (e.g. "--no-includes"). exec.CommandContext prevents shell
	// injection, but git's own argument parser could treat a leading-dash
	// value as an option.
	if strings.HasPrefix(value, "-") {
		return fmt.Errorf("refusing to configure %s: value must not start with a dash", label)
	}

	runGit := func() ([]byte, error) {
		return runSystemGitConfig(ctx, containerID, key, value)
	}
	checkProcess := func() (bool, error) {
		return hasActiveGitConfigProcess(ctx, containerID)
	}
	removeLock := func() error {
		rmCmd := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "rm", "-f", "/etc/gitconfig.lock")
		if output, err := rmCmd.CombinedOutput(); err != nil {
			return fmt.Errorf("rm failed: %w: %s", err, strings.TrimSpace(string(output)))
		}
		return nil
	}
	return configureSystemGitWith(ctx, label, gitConfigMaxAttempts, runGit, checkProcess, removeLock)
}

// configureSystemGitWith contains the retry/stale-lock-removal orchestration
// logic extracted from configureSystemGit so it can be tested without Docker.
func configureSystemGitWith(
	ctx context.Context,
	label string,
	maxAttempts int,
	runGit func() ([]byte, error),
	checkProcess func() (bool, error),
	removeLock func() error,
) error {
	var lastOutput string
	var lastErr error

	for attempt := 1; attempt <= maxAttempts; attempt++ {
		output, err := runGit()
		if err == nil {
			return nil
		}

		lastOutput = strings.TrimSpace(string(output))
		lastErr = err
		if !isGitConfigLockError(lastOutput) {
			return fmt.Errorf("failed to configure %s in devcontainer: %w: %s", label, err, lastOutput)
		}

		if attempt < maxAttempts {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt) * 200 * time.Millisecond):
			}
		}
	}

	// Brief settle delay so any git process that started during the final retry
	// attempt has time to appear in the process table.
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(gitConfigSettleDelay):
	}

	active, err := checkProcess()
	if err != nil {
		return fmt.Errorf(
			"failed to configure %s in devcontainer: %w: %s (could not verify stale /etc/gitconfig.lock: %v)",
			label,
			lastErr,
			lastOutput,
			err,
		)
	}
	if active {
		return fmt.Errorf(
			"failed to configure %s in devcontainer: %w: %s (another git config process is still active)",
			label,
			lastErr,
			lastOutput,
		)
	}

	// NOTE: There is a residual TOCTOU race between the process check above and
	// the lock removal below — a new git-config writer could acquire the lock in
	// this window. The risk is low because we only reach this path after all
	// retries are exhausted with no visible writer, and we retry the write after
	// removal.
	if err := removeLock(); err != nil {
		return fmt.Errorf(
			"failed to remove stale /etc/gitconfig.lock while configuring %s (last git error: %v): %w",
			label,
			lastErr,
			err,
		)
	}

	// Check for context cancellation between lock removal and the final write to
	// avoid leaving the container with the lock removed but the config unchanged.
	select {
	case <-ctx.Done():
		return ctx.Err()
	default:
	}

	// Retry the git config write a few times after lock removal — the lock could
	// reappear if a concurrent process starts between rm and git-config.
	for postAttempt := 1; postAttempt <= gitConfigPostCleanupRetries; postAttempt++ {
		output, err := runGit()
		if err == nil {
			return nil
		}
		if postAttempt == gitConfigPostCleanupRetries || !isGitConfigLockError(strings.TrimSpace(string(output))) {
			return fmt.Errorf("failed to configure %s in devcontainer after stale lock cleanup: %w: %s", label, err, strings.TrimSpace(string(output)))
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
	return nil
}

func runSystemGitConfig(ctx context.Context, containerID, key, value string) ([]byte, error) {
	// Use -u root because the container's default user (e.g. "node") may not have
	// write permissions to /etc/gitconfig (system-level git config).
	// Force LANG=C so git error messages are always in English — isGitConfigLockError
	// matches on the English-locale error string.
	cmd := exec.CommandContext(
		ctx,
		"docker",
		"exec",
		"-u", "root",
		"-e", "LANG=C",
		"-e", "LC_ALL=C",
		containerID,
		"git",
		"config",
		"--system",
		key,
		value,
	)
	return cmd.CombinedOutput()
}

func isGitConfigLockError(output string) bool {
	return strings.Contains(output, "could not lock config file /etc/gitconfig: File exists")
}

func hasActiveGitConfigProcess(ctx context.Context, containerID string) (bool, error) {
	// Try ps -eo args first (POSIX). Fall back to /proc/*/cmdline for minimal
	// containers (Alpine/BusyBox) where ps -eo args may not be available.
	cmd := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID, "ps", "-eo", "args")
	output, err := cmd.CombinedOutput()
	if err != nil {
		// Fallback: read /proc/*/cmdline which is universally available on Linux.
		fallbackCmd := exec.CommandContext(ctx, "docker", "exec", "-u", "root", containerID,
			"sh", "-c", `cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\0' ' '`)
		fallbackOut, fallbackErr := fallbackCmd.CombinedOutput()
		if fallbackErr != nil {
			return false, fmt.Errorf("failed to inspect container processes: %w: %s (fallback also failed: %v)", err, strings.TrimSpace(string(output)), fallbackErr)
		}
		return gitConfigProcessActive(string(fallbackOut)), nil
	}

	return gitConfigProcessActive(string(output)), nil
}

// gitConfigProcessRe matches process lines where the binary is "git" (or a
// path ending in /git) followed by the "config" subcommand, or is
// "git-config" (the plumbing binary). Substring-only matching like
// strings.Contains("git config") would false-positive on unrelated commands
// such as "python3 check-git-config-settings.py".
var gitConfigProcessRe = regexp.MustCompile(`(?:^|/)git(?:-config|\s+config)(?:\s|$)`)

func gitConfigProcessActive(psOutput string) bool {
	for _, line := range strings.Split(psOutput, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if gitConfigProcessRe.MatchString(trimmed) {
			return true
		}
	}
	return false
}

func resolveGitIdentity(state *bootstrapState) (name string, email string, ok bool) {
	if state == nil {
		return "", "", false
	}

	email = strings.TrimSpace(state.GitUserEmail)
	name = strings.TrimSpace(state.GitUserName)

	// Enforce length limits on user-supplied identity values to prevent
	// oversized values from being written to /etc/gitconfig.
	if len(email) > gitConfigMaxEmailLen {
		email = email[:gitConfigMaxEmailLen]
	}
	if len(name) > gitConfigMaxNameLen {
		name = name[:gitConfigMaxNameLen]
	}

	// Noreply email fallback: when the user has no public email, construct a
	// GitHub noreply address from their GitHub ID and login name. This ensures
	// git commit always works even for users with private email settings.
	if email == "" {
		githubID := strings.TrimSpace(state.GitHubID)
		if githubID == "" {
			return "", "", false
		}
		// Derive a safe login from the name or fall back to "user"
		login := "user"
		if name != "" {
			login = strings.ToLower(strings.ReplaceAll(name, " ", "-"))
		}
		email = githubID + "+" + login + "@users.noreply.github.com"
		slog.Info("Using noreply email fallback for git identity", "email", email)
	}

	if name != "" {
		return name, email, true
	}

	if at := strings.Index(email, "@"); at > 0 {
		return email[:at], email, true
	}
	return "workspace-user", email, true
}

func ensureGitIdentity(ctx context.Context, cfg *config.Config, state *bootstrapState) error {
	gitUserName, gitUserEmail, ok := resolveGitIdentity(state)
	if !ok {
		if state == nil {
			slog.Warn("Git identity skipped — bootstrap state is nil")
		} else {
			slog.Warn("Git identity skipped — email is required", "name", state.GitUserName, "email", state.GitUserEmail)
		}
		return nil
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		return fmt.Errorf("failed to locate devcontainer for git identity setup: %w", err)
	}

	if err := configureSystemGit(ctx, containerID, "user.email", gitUserEmail, "git user.email"); err != nil {
		return err
	}

	if err := configureSystemGit(ctx, containerID, "user.name", gitUserName, "git user.name"); err != nil {
		return err
	}

	slog.Info("Configured git identity in devcontainer", "containerID", containerID, "name", gitUserName, "email", gitUserEmail)
	return nil
}

// buildSAMEnvScript generates a shell script that exports SAM platform metadata
// as environment variables. Only non-empty values are included.
// GitHub credentials are intentionally resolved on demand via the credential
// helper/gh wrapper rather than persisted as static GH_TOKEN exports.
func buildSAMEnvScript(cfg *config.Config, _ string) string {
	baseDomain := config.DeriveBaseDomain(cfg.ControlPlaneURL)

	type envEntry struct {
		key, value string
	}
	entries := []envEntry{
		{"SAM_API_URL", strings.TrimRight(cfg.ControlPlaneURL, "/")},
		{"SAM_BRANCH", cfg.Branch},
		{"SAM_NODE_ID", cfg.NodeID},
		{"SAM_PROJECT_ID", cfg.ProjectID},
		{"SAM_CHAT_SESSION_ID", cfg.ChatSessionID},
		{"SAM_TASK_ID", cfg.TaskID},
		{"SAM_REPOSITORY", cfg.Repository},
		{"SAM_WORKSPACE_ID", cfg.WorkspaceID},
	}
	if baseDomain != "" && cfg.WorkspaceID != "" {
		entries = append(entries, envEntry{"SAM_WORKSPACE_URL", fmt.Sprintf("https://ws-%s.%s", cfg.WorkspaceID, baseDomain)})
	}

	var sb strings.Builder
	sb.WriteString("# SAM workspace environment variables (auto-generated)\n")
	for _, e := range entries {
		if e.value != "" {
			// Use single-quoted values to prevent shell expansion of $(), backticks, etc.
			// See INJ-VULN-02 in Shannon security assessment: %q (double-quote) allows
			// POSIX shell command substitution inside the quoted string.
			sb.WriteString(fmt.Sprintf("export %s=%s\n", e.key, shellSingleQuote(e.value)))
		}
	}

	if gitrepo.IsGitHubRepo(cfg.Repository) {
		// Dynamic GH_TOKEN fallback: if the static value was empty (e.g. token
		// wasn't available at provisioning time), fetch a fresh one from the git
		// credential helper on shell startup. This ensures agent-invoked shells always
		// have a working GH_TOKEN for GitHub-backed projects.
		sb.WriteString("\n# Dynamic GH_TOKEN fallback — fetch from credential helper if not set\n")
		sb.WriteString("if [ -z \"$GH_TOKEN\" ] && command -v git >/dev/null 2>&1; then\n")
		sb.WriteString("  _gh_token=$(printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill 2>/dev/null | sed -n 's/^password=//p')\n")
		sb.WriteString("  if [ -n \"$_gh_token\" ]; then\n")
		sb.WriteString("    export GH_TOKEN=\"$_gh_token\"\n")
		sb.WriteString("  fi\n")
		sb.WriteString("  unset _gh_token\n")
		sb.WriteString("fi\n")
	}

	return sb.String()
}

// buildSAMStaticEnv returns a shell-quoted env file (POSIX single-quoting via
// shellSingleQuote) for /etc/sam/env. Format: export KEY='value'.
// Parsed by ReadContainerEnvFiles (parseEnvExportLines) for ACP sessions.
// GH_TOKEN is excluded so ACP sessions fetch a fresh scoped token at startup.
func buildSAMStaticEnv(cfg *config.Config, _ string) string {
	baseDomain := config.DeriveBaseDomain(cfg.ControlPlaneURL)

	type envEntry struct {
		key, value string
	}
	entries := []envEntry{
		{"SAM_API_URL", strings.TrimRight(cfg.ControlPlaneURL, "/")},
		{"SAM_BRANCH", cfg.Branch},
		{"SAM_NODE_ID", cfg.NodeID},
		{"SAM_PROJECT_ID", cfg.ProjectID},
		{"SAM_CHAT_SESSION_ID", cfg.ChatSessionID},
		{"SAM_TASK_ID", cfg.TaskID},
		{"SAM_REPOSITORY", cfg.Repository},
		{"SAM_WORKSPACE_ID", cfg.WorkspaceID},
	}
	if baseDomain != "" && cfg.WorkspaceID != "" {
		entries = append(entries, envEntry{"SAM_WORKSPACE_URL", fmt.Sprintf("https://ws-%s.%s", cfg.WorkspaceID, baseDomain)})
	}

	var sb strings.Builder
	sb.WriteString("# SAM workspace environment variables (auto-generated)\n")
	for _, e := range entries {
		if e.value != "" {
			// Use single-quoted values to prevent shell expansion of $(), backticks, etc.
			// Matches the safer pattern used by buildSAMEnvScript. See INJ-VULN-02.
			sb.WriteString(fmt.Sprintf("export %s=%s\n", e.key, shellSingleQuote(e.value)))
		}
	}
	return sb.String()
}

// ensureSAMEnvironment injects SAM platform metadata as environment variables into
// the devcontainer. Variables are written to /etc/profile.d/sam-env.sh (sourced by
// login/interactive shells) and /etc/sam/env (for non-shell consumers).
// GitHub tokens are resolved on demand; githubToken is accepted for legacy call
// sites but is not persisted into either environment file.
func ensureSAMEnvironment(ctx context.Context, cfg *config.Config, githubToken string) error {
	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		return fmt.Errorf("failed to locate devcontainer for SAM environment setup: %w", err)
	}

	shellScript := buildSAMEnvScript(cfg, githubToken)

	// Write /etc/profile.d/sam-env.sh (sourced by login shells, includes
	// dynamic GH_TOKEN fallback) and /etc/sam/env (static KEY=VALUE only,
	// parsed by ReadContainerEnvFiles for ACP sessions).
	// The two files are written separately because /etc/sam/env must be a
	// simple parseable format without shell command substitution.
	writeCmd := exec.CommandContext(
		ctx, "docker", "exec", "-u", "root", "-i", containerID,
		"sh", "-c", "mkdir -p /etc/sam && cat > /etc/profile.d/sam-env.sh",
	)
	writeCmd.Stdin = strings.NewReader(shellScript)
	if output, err := writeCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to write SAM shell script: %w: %s", err, strings.TrimSpace(string(output)))
	}

	// Write static-only env file (strip the dynamic fallback block).
	staticEnv := buildSAMStaticEnv(cfg, githubToken)
	writeEnvCmd := exec.CommandContext(
		ctx, "docker", "exec", "-u", "root", "-i", containerID,
		"sh", "-c", "cat > /etc/sam/env",
	)
	writeEnvCmd.Stdin = strings.NewReader(staticEnv)
	if output, err := writeEnvCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("failed to write SAM env file: %w: %s", err, strings.TrimSpace(string(output)))
	}

	slog.Info("Configured SAM environment in devcontainer", "containerID", containerID)
	return nil
}

func buildProjectRuntimeEnvScript(envVars []ProjectRuntimeEnvVar) (string, error) {
	var sb strings.Builder
	sb.WriteString("# Project runtime environment variables (auto-generated)\n")

	for _, envVar := range envVars {
		key := strings.TrimSpace(envVar.Key)
		if !projectEnvKeyPattern.MatchString(key) {
			return "", fmt.Errorf("invalid project env var key %q", envVar.Key)
		}
		value := envVar.Value
		if envVar.IsSecret {
			value = "__SAM_SECRET_REQUIRES_EXEC_WITH_SECRETS__" + key + "__"
		}
		sb.WriteString(fmt.Sprintf("export %s=%s\n", key, shellSingleQuote(value)))
	}

	return sb.String(), nil
}

func normalizeProjectRuntimeFilePath(rawPath string) (string, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", fmt.Errorf("project file path is required")
	}

	// Reject .. segments before filepath.Clean which would resolve them away.
	// This catches traversal attempts like /home/node/../../etc/shadow.
	slashed := strings.ReplaceAll(trimmed, "\\", "/")
	for _, seg := range strings.Split(slashed, "/") {
		if seg == ".." {
			return "", fmt.Errorf("project file path must not contain dot-dot segments")
		}
	}

	normalized := filepath.ToSlash(filepath.Clean(trimmed))

	// Allow absolute paths — files are injected into the devcontainer which is
	// already a sandbox. The .. traversal check above is sufficient protection.
	if strings.HasPrefix(normalized, "/") {
		return normalized, nil
	}

	// Home-relative paths (~/.ssh/config is ok, ~/.ssh/authorized_keys is not)
	if strings.HasPrefix(normalized, "~/") {
		blockedPaths := []string{
			"~/.ssh/authorized_keys",
			"~/.ssh/authorized_keys2",
			"~/.ssh/rc",
			"~/.ssh/environment",
		}
		for _, blocked := range blockedPaths {
			if normalized == blocked {
				return "", fmt.Errorf("path %s is not allowed for security reasons", normalized)
			}
		}
		return normalized, nil
	}

	// Relative paths: reject current-dir-only
	if normalized == "." {
		return "", fmt.Errorf("project file path must not be current directory")
	}

	return normalized, nil
}

func shellSingleQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\"'\"'") + "'"
}

func ensureProjectRuntimeAssets(
	ctx context.Context,
	cfg *config.Config,
	envVars []ProjectRuntimeEnvVar,
	files []ProjectRuntimeFile,
) error {
	if len(envVars) == 0 && len(files) == 0 {
		return nil
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		return fmt.Errorf("failed to locate devcontainer for project runtime injection: %w", err)
	}

	if len(envVars) > 0 {
		script, scriptErr := buildProjectRuntimeEnvScript(envVars)
		if scriptErr != nil {
			return scriptErr
		}

		writeCmd := exec.CommandContext(
			ctx, "docker", "exec", "-u", "root", "-i", containerID,
			"sh", "-c", "mkdir -p /etc/sam && cat > /etc/profile.d/sam-project-env.sh && cp /etc/profile.d/sam-project-env.sh /etc/sam/project-env",
		)
		writeCmd.Stdin = strings.NewReader(script)
		if output, writeErr := writeCmd.CombinedOutput(); writeErr != nil {
			return fmt.Errorf("failed to write project runtime env script: %w: %s", writeErr, strings.TrimSpace(string(output)))
		}
	}

	if len(files) > 0 {
		baseDir := strings.TrimSpace(cfg.ContainerWorkDir)
		if baseDir == "" {
			return fmt.Errorf("container workdir is required to inject project runtime files")
		}

		for _, file := range files {
			normalizedPath, normalizeErr := normalizeProjectRuntimeFilePath(file.Path)
			if normalizeErr != nil {
				return normalizeErr
			}

			var targetPath string
			if strings.HasPrefix(normalizedPath, "/") || strings.HasPrefix(normalizedPath, "~/") {
				// Absolute or home-relative path: use as-is inside the container
				targetPath = normalizedPath
			} else {
				// Relative path: resolve against container work directory
				targetPath = filepath.ToSlash(filepath.Join(baseDir, normalizedPath))
			}
			targetDir := filepath.ToSlash(filepath.Dir(targetPath))

			writeCmd := exec.CommandContext(
				ctx, "docker", "exec", "-u", "root", "-i", containerID,
				"sh", "-c", fmt.Sprintf("mkdir -p %s && cat > %s", shellSingleQuote(targetDir), shellSingleQuote(targetPath)),
			)
			writeCmd.Stdin = strings.NewReader(file.Content)
			if output, writeErr := writeCmd.CombinedOutput(); writeErr != nil {
				return fmt.Errorf("failed to write project runtime file %s: %w: %s", normalizedPath, writeErr, strings.TrimSpace(string(output)))
			}
		}
	}

	slog.Info("Injected project runtime assets in devcontainer", "containerID", containerID, "envVarCount", len(envVars), "fileCount", len(files))
	return nil
}

type readyRequestBody struct {
	Status           string `json:"status"`
	WorkspaceProfile string `json:"workspaceProfile,omitempty"`
}

func markWorkspaceReady(ctx context.Context, cfg *config.Config, status, workspaceProfile string) error {
	if status == "" {
		status = workspaceReadyStatusRunning
	}

	body, err := json.Marshal(readyRequestBody{Status: status, WorkspaceProfile: workspaceProfile})
	if err != nil {
		return fmt.Errorf("failed to encode ready request body: %w", err)
	}

	endpoint := fmt.Sprintf("%s/api/workspaces/%s/ready", strings.TrimRight(cfg.ControlPlaneURL, "/"), cfg.WorkspaceID)

	requestTimeout := cfg.WorkspaceReadyCallbackTimeout
	if requestTimeout <= 0 {
		requestTimeout = 30 * time.Second
	}

	return callbackretry.Do(ctx, callbackretry.DefaultConfig(), "workspace-ready", func(retryCtx context.Context) error {
		// Per-request timeout to prevent a single hung request from consuming the entire retry budget
		requestCtx, cancel := context.WithTimeout(retryCtx, requestTimeout)
		defer cancel()

		req, err := http.NewRequestWithContext(requestCtx, http.MethodPost, endpoint, bytes.NewReader(body))
		if err != nil {
			return fmt.Errorf("failed to create ready request: %w", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+cfg.CallbackToken)

		readyClient := config.NewControlPlaneClient(cfg.WorkspaceReadyCallbackTimeout)
		res, err := readyClient.Do(req)
		if err != nil {
			return fmt.Errorf("failed to call ready endpoint: %w", err)
		}
		defer res.Body.Close()

		if res.StatusCode < 200 || res.StatusCode >= 300 {
			respBody, _ := io.ReadAll(io.LimitReader(res.Body, 8*1024))
			err := fmt.Errorf("ready endpoint returned HTTP %d: %s", res.StatusCode, strings.TrimSpace(string(respBody)))
			// 4xx errors are permanent — retrying won't help
			if res.StatusCode >= 400 && res.StatusCode < 500 {
				return callbackretry.Permanent(err)
			}
			return err
		}

		slog.Info("Workspace marked ready", "workspaceID", cfg.WorkspaceID, "status", status)
		return nil
	})
}

func createCheckoutBranch(ctx context.Context, workspaceDir, cloneBranch, checkoutBranch string) error {
	if cloneBranch == checkoutBranch {
		return nil
	}
	remoteRef := "refs/remotes/origin/" + checkoutBranch
	cmd := exec.CommandContext(ctx, gitBinaryPath, "-C", workspaceDir, "show-ref", "--verify", "--quiet", remoteRef)
	if err := cmd.Run(); err == nil {
		cmd = exec.CommandContext(ctx, gitBinaryPath, "-C", workspaceDir, "checkout", "--track", "-b", checkoutBranch, "origin/"+checkoutBranch)
		output, checkoutErr := cmd.CombinedOutput()
		if checkoutErr != nil {
			return fmt.Errorf("failed to check out existing remote branch %q: %w: %s", checkoutBranch, checkoutErr, strings.TrimSpace(string(output)))
		}
		return nil
	} else {
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.ExitCode() != 1 {
			return fmt.Errorf("failed to inspect remote checkout branch %q: %w", checkoutBranch, err)
		}
	}
	cmd = exec.CommandContext(ctx, gitBinaryPath, "-C", workspaceDir, "checkout", "-b", checkoutBranch)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("failed to create checkout branch %q from %q: %w: %s", checkoutBranch, cloneBranch, err, strings.TrimSpace(string(output)))
	}
	return nil
}

func normalizeRepoURL(repo string) string {
	repo = strings.TrimSpace(repo)
	if strings.HasPrefix(repo, "http://") || strings.HasPrefix(repo, "https://") {
		if !strings.HasSuffix(repo, ".git") {
			return repo + ".git"
		}
		return repo
	}

	repo = strings.TrimPrefix(repo, "github.com/")
	repo = strings.TrimPrefix(repo, "https://github.com/")
	repo = strings.TrimPrefix(repo, "http://github.com/")
	repo = strings.TrimSuffix(repo, ".git")
	return "https://github.com/" + repo + ".git"
}

func withGitHubToken(repoURL, token string) (string, error) {
	return withGitToken(repoURL, token, nil)
}

func withGitToken(repoURL, token string, cfg *config.Config) (string, error) {
	if token == "" {
		return repoURL, nil
	}

	u, err := url.Parse(repoURL)
	if err != nil {
		return "", err
	}
	if u.Scheme != "https" {
		return repoURL, nil
	}

	// Only inject credentials for hosts we actually vend tokens for.
	host := strings.ToLower(u.Host)
	isGitLabHost := cfg != nil &&
		strings.EqualFold(strings.TrimSpace(cfg.RepoProvider), "gitlab") &&
		strings.EqualFold(strings.TrimSpace(cfg.RepositoryHost), host)
	hostedArtifactsHost := isBoundHostedArtifactsHost(cfg, host)
	if !gitrepo.IsKnownGitHost(host) && !isGitLabHost && !hostedArtifactsHost {
		return repoURL, nil
	}

	// For GitHub repos use "x-access-token"; for Artifacts (Cloudflare or a
	// self-hosted SAM git server) use "x"; for GitLab OAuth use "oauth2".
	username := "x-access-token"
	if gitrepo.IsArtifactsHost(host) || hostedArtifactsHost {
		username = "x"
	} else if isGitLabHost {
		username = "oauth2"
	}
	u.User = url.UserPassword(username, token)
	return u.String(), nil
}

func firstNonEmptyString(vals ...string) string {
	for _, val := range vals {
		if strings.TrimSpace(val) != "" {
			return strings.TrimSpace(val)
		}
	}
	return ""
}

// needsCredentialHelper returns true if the repo requires a git credential
// helper for authentication (GitHub or Cloudflare Artifacts).
func needsCredentialHelper(repo string) bool {
	if strings.TrimSpace(repo) == "" {
		return false
	}
	normalized := normalizeRepoURL(repo)
	u, err := url.Parse(normalized)
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Host)
	return gitrepo.IsKnownGitHost(host)
}

func needsCredentialHelperForConfig(cfg *config.Config) bool {
	if cfg == nil {
		return false
	}
	if strings.TrimSpace(cfg.RepositoryHost) != "" && strings.EqualFold(strings.TrimSpace(cfg.RepoProvider), "gitlab") {
		return true
	}
	if isBoundHostedArtifactsHost(cfg, cfg.RepositoryHost) {
		return true
	}
	return needsCredentialHelper(firstNonEmptyString(cfg.CloneURL, cfg.Repository))
}

func redactSecret(input, secret string) string {
	if secret == "" {
		return input
	}
	return strings.ReplaceAll(input, secret, "***")
}

func loadState(path string) (*bootstrapState, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}

	var state bootstrapState
	if err := json.Unmarshal(data, &state); err != nil {
		return nil, err
	}
	if state.WorkspaceID == "" || state.CallbackToken == "" {
		return nil, errors.New("bootstrap state is missing required fields")
	}
	return &state, nil
}

func saveState(path string, state *bootstrapState) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}

	encoded, err := json.Marshal(state)
	if err != nil {
		return err
	}

	return os.WriteFile(path, encoded, 0o600)
}
