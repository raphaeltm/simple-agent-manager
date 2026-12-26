package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/gitrepo"
)

type standaloneCloneSpec struct {
	URL      string
	Host     string
	Username string
	Token    string
}

var runStandaloneGitCommand = func(ctx context.Context, workDir string, extraEnv []string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, standaloneGitBinaryPath, args...)
	if workDir != "" {
		cmd.Dir = workDir
	}
	if len(extraEnv) > 0 {
		cmd.Env = append(os.Environ(), extraEnv...)
	}
	output, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(output)), err
}

func standaloneWorkspaceWorkDir(runtime *WorkspaceRuntime, cfgWorkDir, cfgContainerWorkDir string) string {
	for _, candidate := range []string{
		runtime.ContainerWorkDir,
		runtime.WorkspaceDir,
		cfgContainerWorkDir,
		cfgWorkDir,
	} {
		if trimmed := strings.TrimSpace(candidate); trimmed != "" {
			return trimmed
		}
	}
	return "/workspaces"
}

func validateStandaloneWorkspaceWorkDir(workDir string) (string, error) {
	clean := filepath.Clean(strings.TrimSpace(workDir))
	if clean == "." || clean == string(filepath.Separator) {
		return "", fmt.Errorf("refusing unsafe standalone workspace directory %q", workDir)
	}
	if clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("refusing relative standalone workspace directory %q", workDir)
	}
	return clean, nil
}

func standaloneRepositoryPresent(workDir string) (bool, error) {
	if _, err := os.Stat(filepath.Join(workDir, ".git")); err == nil {
		return true, nil
	} else if os.IsNotExist(err) {
		return false, nil
	} else {
		return false, fmt.Errorf("failed to inspect standalone repository: %w", err)
	}
}

func noopStandaloneCloneCredentialCleanup() {
	// No temporary credential helper was created, so there is nothing to remove.
}

func (s *Server) updateStandaloneRuntimeWorkDir(runtime *WorkspaceRuntime, workDir string) *WorkspaceRuntime {
	s.workspaceMu.Lock()
	defer s.workspaceMu.Unlock()

	if current := s.workspaces[runtime.ID]; current != nil {
		current.WorkspaceDir = workDir
		current.ContainerWorkDir = workDir
		current.ContainerLabelValue = workDir
		return current
	}
	return runtime
}

func (s *Server) cloneStandaloneRepository(ctx context.Context, runtime *WorkspaceRuntime, workDir string) error {
	cloneSpec, err := s.standaloneCloneSpec(ctx, runtime)
	if err != nil {
		return err
	}

	extraEnv, cleanup, err := standaloneCloneCredentialEnv(cloneSpec)
	if err != nil {
		return err
	}
	defer cleanup()

	branch := strings.TrimSpace(runtime.Branch)
	if branch == "" {
		branch = "main"
	}

	cloneBranch := strings.TrimSpace(runtime.BaseBranch)
	if cloneBranch == "" {
		cloneBranch = branch
	}

	// Standalone clones run synchronously inside the control plane's
	// create-workspace request deadline, so clone cost must stay proportional
	// to the working tree, not the full history pack. The partial-clone filter
	// (default blob:none) skips unreferenced historical blobs; later blob
	// access lazy-fetches through the persistent credential helper installed
	// by ConfigureStandaloneGitCredentialHelper.
	cloneFilter := s.config.StandaloneCloneFilter
	// Never add --single-branch: a single-branch clone has no
	// refs/remotes/origin/HEAD, which session snapshots use to leave
	// default-branch history out of the WIP bundle (session_snapshot_bundle.go).
	args := []string{"clone"}
	if cloneFilter != "" {
		args = append(args, "--filter="+cloneFilter)
	}
	args = append(args, "--branch", cloneBranch, cloneSpec.URL, workDir)
	if helperPath := standaloneCloneCredentialHelperPath(extraEnv); helperPath != "" {
		args = append([]string{"-c", "credential.helper=" + helperPath}, args...)
	}

	repository := strings.TrimSpace(runtime.Repository)
	slog.Info("Cloning standalone repository", "workspace", runtime.ID, "repository", repository, "branch", branch, "workDir", workDir, "cloneFilter", cloneFilter)
	output, err := runStandaloneGitCommand(ctx, "", extraEnv, args...)
	if err != nil {
		return fmt.Errorf("standalone git clone failed: %w: %s", err, redactStandaloneCloneSecrets(output, cloneSpec.Token))
	}
	// Surface clone warnings even on success: when the remote does not support
	// partial clone (no uploadpack.allowFilter), git warns and silently falls
	// back to a FULL clone — exactly the slow path this filter exists to avoid.
	// Without this log there is no production signal that the fallback happened.
	if warnings := standaloneCloneWarnings(output); warnings != "" {
		slog.Warn("Standalone clone completed with git warnings",
			"workspace", runtime.ID,
			"repository", repository,
			"cloneFilter", cloneFilter,
			"warnings", redactStandaloneCloneSecrets(warnings, cloneSpec.Token))
	}

	if output, err := runStandaloneGitCommand(ctx, "", nil, "-C", workDir, "remote", "set-url", "origin", cloneSpec.URL); err != nil {
		return fmt.Errorf("failed to sanitize standalone repository origin URL: %w: %s", err, output)
	}
	if err := checkoutStandaloneBranch(ctx, workDir, cloneBranch, branch, extraEnv); err != nil {
		if rmErr := os.RemoveAll(workDir); rmErr != nil {
			slog.Warn("Failed to clean standalone workspace after checkout failure", "workspace", runtime.ID, "error", rmErr)
		}
		return fmt.Errorf("standalone checkout failed: %s", redactStandaloneCloneSecrets(err.Error(), cloneSpec.Token))
	}
	return nil
}

// Preserve an existing output ref; otherwise start the generated branch at the base.
func checkoutStandaloneBranch(ctx context.Context, workDir, baseBranch, branch string, extraEnv []string) error {
	// A partial clone may fetch blobs when checking out an existing output branch.
	// Keep the same scoped credentials until that checkout has finished.
	run := func(args ...string) (string, error) {
		if helper := standaloneCloneCredentialHelperPath(extraEnv); helper != "" {
			args = append([]string{"-c", "credential.helper=" + helper}, args...)
		}
		return runStandaloneGitCommand(ctx, workDir, extraEnv, args...)
	}
	if branch == baseBranch {
		return nil
	}
	_, err := run("show-ref", "--verify", "--quiet", "refs/remotes/origin/"+branch)
	args := []string{"checkout", "-b", branch}
	if err == nil {
		args = []string{"checkout", "--track", "-b", branch, "origin/" + branch}
	} else {
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.ExitCode() != 1 {
			return fmt.Errorf("failed to inspect standalone checkout branch %q: %w", branch, err)
		}
	}
	if output, err := run(args...); err != nil {
		return fmt.Errorf("failed to check out standalone branch %q: %w: %s", branch, err, output)
	}
	return nil
}

// standaloneCloneWarnings extracts the bounded set of "warning:" lines from git
// clone output so silent behavior downgrades (e.g. a server ignoring
// --filter) are diagnosable without persisting full command output.
func standaloneCloneWarnings(output string) string {
	const maxWarningsBytes = 1024
	var lines []string
	for _, line := range strings.Split(output, "\n") {
		if strings.Contains(strings.ToLower(line), "warning:") {
			lines = append(lines, strings.TrimSpace(line))
		}
	}
	joined := strings.Join(lines, "; ")
	if len(joined) > maxWarningsBytes {
		joined = joined[:maxWarningsBytes]
	}
	return joined
}

func (s *Server) prepareStandaloneWorkspaceRuntime(ctx context.Context, runtime *WorkspaceRuntime) error {
	if runtime == nil {
		return fmt.Errorf("workspace runtime is required")
	}

	workDir := standaloneWorkspaceWorkDir(runtime, s.config.WorkspaceDir, s.config.ContainerWorkDir)
	var err error
	workDir, err = validateStandaloneWorkspaceWorkDir(workDir)
	if err != nil {
		return err
	}

	if err := os.MkdirAll(filepath.Dir(workDir), 0o755); err != nil {
		return fmt.Errorf("failed to create standalone workspace parent directory: %w", err)
	}

	if err := s.createOwnedWorkspaceRoot(runtime, workDir); err != nil {
		return err
	}
	runtime = s.updateStandaloneRuntimeWorkDir(runtime, workDir)

	repository := strings.TrimSpace(runtime.Repository)
	if repository == "" {
		if err := os.MkdirAll(workDir, 0o755); err != nil {
			return fmt.Errorf("failed to create standalone workspace directory: %w", err)
		}
		s.persistStandaloneWorkspace(runtime)
		return nil
	}

	repositoryPresent, err := standaloneRepositoryPresent(workDir)
	if err != nil {
		return err
	}
	if repositoryPresent {
		gitrepo.ConfigureInternalRemote(ctx, workDir, runtime.InternalGitURL)
		slog.Info("Standalone repository already present, skipping clone", "workspace", runtime.ID, "workDir", workDir)
		s.persistStandaloneWorkspace(runtime)
		return nil
	}

	// Git can clone into an empty existing directory. Never clear unknown user data.
	if entries, err := os.ReadDir(workDir); err == nil && len(entries) > 0 {
		return fmt.Errorf("refusing to replace nonempty standalone workspace directory")
	} else if err != nil && !os.IsNotExist(err) {
		return err
	}

	if err := s.cloneStandaloneRepository(ctx, runtime, workDir); err != nil {
		return err
	}

	gitrepo.ConfigureInternalRemote(ctx, workDir, runtime.InternalGitURL)
	configureStandaloneGitIdentity(ctx, runtime)
	s.persistStandaloneWorkspace(runtime)
	return nil
}

// persistStandaloneWorkspace holds the lock while it writes, so it cannot put an older copy over a
// token that is renewed meanwhile.
func (s *Server) persistStandaloneWorkspace(runtime *WorkspaceRuntime) {
	s.workspaceMu.RLock()
	defer s.workspaceMu.RUnlock()
	s.persistWorkspaceMetadata(runtime)
}

// reprovisionStandaloneWorkspace is a restart or rebuild where the agent itself runs inside the
// workspace: there is no devcontainer to build, and the files that are there stay as they are.
func (s *Server) reprovisionStandaloneWorkspace(ctx context.Context, runtime *WorkspaceRuntime) error {
	if s.config.BootstrapTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, s.config.BootstrapTimeout)
		defer cancel()
	}
	if err := s.prepareStandaloneWorkspaceRuntime(ctx, runtime); err != nil {
		return err
	}
	callbackToken := s.runtimeCallbackToken(runtime)
	if callbackToken == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, s.config.WorkspaceReadyCallbackTimeout)
	defer cancel()
	if err := s.notifyWorkspaceReady(ctx, runtime.ID, callbackToken, "running"); err != nil {
		return &bootstrap.CallbackError{Err: err, Status: "running"} // sent again with the heartbeat
	}
	return nil
}

// configureStandaloneGitIdentity lets the agent commit as the person whose workspace this is, unless
// the home folder already names an author. Without one Git refuses to commit, which the agent can
// still solve itself, so a failure does not stop the workspace.
func configureStandaloneGitIdentity(ctx context.Context, runtime *WorkspaceRuntime) {
	name, email, ok := bootstrap.GitIdentity(runtime.GitUserName, runtime.GitUserEmail, runtime.GitHubID)
	if !ok {
		slog.Warn("Git author not set: nothing is known about the workspace's user", "workspace", runtime.ID)
		return
	}
	for key, value := range map[string]string{"user.name": name, "user.email": email} {
		if _, err := runStandaloneGitCommand(ctx, "", nil, "config", "--global", key); err == nil {
			continue
		}
		if output, err := runStandaloneGitCommand(ctx, "", nil, "config", "--global", key, value); err != nil {
			slog.Warn("Git author not set", "workspace", runtime.ID, "setting", key, "error", err, "output", output)
		}
	}
}

func (s *Server) standaloneCloneSpec(ctx context.Context, runtime *WorkspaceRuntime) (standaloneCloneSpec, error) {
	repositoryURL := gitrepo.NormalizeURL(runtime.Repository)
	var tokenResponse *gitTokenResponse

	if callbackToken := s.runtimeCallbackToken(runtime); callbackToken != "" {
		resp, err := s.fetchGitTokenResponseForWorkspace(ctx, runtime.ID, callbackToken)
		if err != nil {
			slog.Warn("Standalone repository clone proceeding without git token", "workspace", runtime.ID, "error", err)
		} else {
			tokenResponse = resp
			if cloneURL := strings.TrimSpace(resp.CloneURL); cloneURL != "" {
				repositoryURL = cloneURL
			}
		}
	}

	spec, err := standaloneCloneSpecForURL(repositoryURL, tokenResponse)
	if err != nil {
		return standaloneCloneSpec{}, err
	}
	return spec, nil
}

func standaloneCloneSpecForURL(repositoryURL string, tokenResponse *gitTokenResponse) (standaloneCloneSpec, error) {
	parsed, err := url.Parse(strings.TrimSpace(repositoryURL))
	if err != nil {
		return standaloneCloneSpec{}, fmt.Errorf("failed to parse repository URL: %w", err)
	}
	if parsed.Scheme == "" || parsed.Host == "" {
		return standaloneCloneSpec{}, fmt.Errorf("repository URL must include scheme and host")
	}

	spec := standaloneCloneSpec{
		URL:  parsed.String(),
		Host: strings.ToLower(parsed.Host),
	}
	if tokenResponse != nil {
		spec.Token = strings.TrimSpace(tokenResponse.Token)
		spec.Username = strings.TrimSpace(tokenResponse.Username)
	}

	if parsed.User != nil {
		spec.Username = parsed.User.Username()
		if password, ok := parsed.User.Password(); ok && password != "" {
			spec.Token = password
		}
		parsed.User = nil
		spec.URL = parsed.String()
	}

	if spec.Token != "" && spec.Username == "" {
		spec.Username = "x-access-token"
		if gitrepo.IsArtifactsHost(spec.Host) {
			spec.Username = "x"
		}
	}

	return spec, nil
}

func standaloneCloneCredentialEnv(spec standaloneCloneSpec) ([]string, func(), error) {
	if strings.TrimSpace(spec.Token) == "" || strings.TrimSpace(spec.Host) == "" {
		return nil, noopStandaloneCloneCredentialCleanup, nil
	}

	helper, err := os.CreateTemp("", "sam-standalone-git-credential-*")
	if err != nil {
		return nil, noopStandaloneCloneCredentialCleanup, fmt.Errorf("failed to create standalone git credential helper: %w", err)
	}
	helperPath := helper.Name()
	if _, err := helper.WriteString(standaloneCloneCredentialHelperScript); err != nil {
		_ = helper.Close()
		_ = os.Remove(helperPath)
		return nil, noopStandaloneCloneCredentialCleanup, fmt.Errorf("failed to write standalone git credential helper: %w", err)
	}
	if err := helper.Close(); err != nil {
		_ = os.Remove(helperPath)
		return nil, noopStandaloneCloneCredentialCleanup, fmt.Errorf("failed to close standalone git credential helper: %w", err)
	}
	if err := os.Chmod(helperPath, 0o700); err != nil {
		_ = os.Remove(helperPath)
		return nil, noopStandaloneCloneCredentialCleanup, fmt.Errorf("failed to chmod standalone git credential helper: %w", err)
	}

	username := strings.TrimSpace(spec.Username)
	if username == "" {
		username = "x-access-token"
	}
	extraEnv := []string{
		"SAM_CLONE_CREDENTIAL_HELPER=" + helperPath,
		"SAM_CLONE_CREDENTIAL_HOST=" + spec.Host,
		"SAM_CLONE_CREDENTIAL_USERNAME=" + username,
		"SAM_CLONE_CREDENTIAL_TOKEN=" + spec.Token,
	}
	if gitrepo.IsGitHubCredentialHost(spec.Host) {
		extraEnv = append(extraEnv, "GH_TOKEN="+spec.Token)
	}
	return extraEnv, func() { _ = os.Remove(helperPath) }, nil
}

func standaloneCloneCredentialHelperPath(env []string) string {
	const prefix = "SAM_CLONE_CREDENTIAL_HELPER="
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			return strings.TrimPrefix(entry, prefix)
		}
	}
	return ""
}

func redactStandaloneCloneSecrets(output string, secrets ...string) string {
	redacted := output
	for _, secret := range secrets {
		if secret = strings.TrimSpace(secret); secret != "" {
			redacted = strings.ReplaceAll(redacted, secret, "[REDACTED]")
		}
	}
	return redacted
}

const standaloneCloneCredentialHelperScript = `#!/bin/sh
[ "${1:-get}" = "get" ] || exit 0
host=""
while IFS= read -r line; do
  [ -z "$line" ] && break
  case "$line" in
    host=*) host="${line#host=}" ;;
  esac
done
[ "$host" = "${SAM_CLONE_CREDENTIAL_HOST:-}" ] || exit 0
[ -n "${SAM_CLONE_CREDENTIAL_TOKEN:-}" ] || exit 0
printf 'username=%s\npassword=%s\n' "${SAM_CLONE_CREDENTIAL_USERNAME:-x-access-token}" "$SAM_CLONE_CREDENTIAL_TOKEN"
`
