package bootstrap

import (
	"context"
	"fmt"
	"log/slog"
	"os/exec"
	"strings"

	"github.com/workspace/vm-agent/internal/aptlock"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/container"
	"github.com/workspace/vm-agent/internal/gitrepo"
)

// GitHubCLIOutcome says what EnsureGitHubCLI did.
type GitHubCLIOutcome string

const (
	// GitHubCLISkipped: the workspace has no GitHub repository, so gh is not needed.
	GitHubCLISkipped GitHubCLIOutcome = "skipped"
	// GitHubCLIPresent: the container already had gh (for example the github-cli feature).
	GitHubCLIPresent GitHubCLIOutcome = "present"
	// GitHubCLIInstalled: gh was installed.
	GitHubCLIInstalled GitHubCLIOutcome = "installed"
)

// gitHubCLIInstallScript adds GitHub's apt source and installs gh (apk on Alpine). It holds
// the container's package lock (aptlock) so it cannot overlap the agent's own install.
const gitHubCLIInstallScript = `set -e
` + aptlock.Prelude + `
cleanup_github_cli_apt() {
  rm -f /etc/apt/sources.list.d/github-cli.list /etc/apt/keyrings/githubcli-archive-keyring.gpg
}
# A concurrent setup may have installed gh while this one waited for the lock.
if command -v gh >/dev/null 2>&1; then
  exit 0
fi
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

// EnsureGitHubCLI installs gh in the workspace's devcontainer when it is missing (common for
// custom devcontainers without the github-cli feature, and for the lightweight image). It is
// slow (seconds) and nothing in setup needs gh, only the agent, so the server runs it in the
// background after setup (startGitHubCLIInstall). A failure leaves the workspace working
// without gh. Nothing configures gh afterwards: the agent's gh reads GH_TOKEN when it runs.
func EnsureGitHubCLI(ctx context.Context, cfg *config.Config) (GitHubCLIOutcome, error) {
	if cfg.Repository == "" || !gitrepo.IsGitHubRepo(cfg.Repository) {
		return GitHubCLISkipped, nil
	}

	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		return "", fmt.Errorf("failed to locate devcontainer for gh CLI check: %w", err)
	}

	if err := exec.CommandContext(ctx, container.DockerCLIPath(), "exec", containerID, "which", "gh").Run(); err == nil {
		slog.Info("gh CLI already available in devcontainer", "containerID", containerID)
		return GitHubCLIPresent, nil
	}

	slog.Info("gh CLI not found in devcontainer, installing", "containerID", containerID)
	installCmd := exec.CommandContext(ctx, container.DockerCLIPath(), "exec", "-u", "root", containerID, "sh", "-c", gitHubCLIInstallScript)
	output, err := installCmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("failed to install gh CLI in devcontainer: %w: %s", err, strings.TrimSpace(string(output)))
	}

	slog.Info("gh CLI installed in devcontainer", "containerID", containerID)
	return GitHubCLIInstalled, nil
}
