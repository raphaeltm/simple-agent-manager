package bootstrap

import (
	"context"
	"fmt"
	"log/slog"
	"math"
	"os/exec"
	"strconv"
	"strings"
	"time"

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
  (command -v wget >/dev/null 2>&1 || (apt-get update && apt-get install -y wget)) && \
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
	installCmd := exec.CommandContext(ctx, container.DockerCLIPath(), gitHubCLIInstallArgs(ctx, containerID)...)
	output, err := installCmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("failed to install gh CLI in devcontainer: %w: %s", err, strings.TrimSpace(string(output)))
	}

	slog.Info("gh CLI installed in devcontainer", "containerID", containerID)
	return GitHubCLIInstalled, nil
}

// boundedInContainerScript runs $2 under the container's `timeout` for $1 seconds when the
// container has a timeout that accepts them. Cancelling the attempt only kills the docker
// exec client, so without this a stuck apt inside the container would keep the shared apt
// lock (aptlock) after SAM gave up. GNU timeout signals the whole process group; images
// whose timeout rejects these arguments (old BusyBox) run the script unbounded, as before.
const boundedInContainerScript = `if timeout -k 10 1 true >/dev/null 2>&1; then exec timeout -k 10 "$1" sh -c "$2"; fi; ` +
	`if timeout 1 true >/dev/null 2>&1; then exec timeout "$1" sh -c "$2"; fi; exec sh -c "$2"`

// gitHubCLIInstallArgs is the docker argv for the install. With a deadline on ctx, the
// work inside the container stops by then too (boundedInContainerScript).
func gitHubCLIInstallArgs(ctx context.Context, containerID string) []string {
	deadline, ok := ctx.Deadline()
	if !ok {
		return []string{"exec", "-u", "root", containerID, "sh", "-c", gitHubCLIInstallScript}
	}
	seconds := int(math.Ceil(time.Until(deadline).Seconds()))
	if seconds < 1 {
		seconds = 1
	}
	return []string{"exec", "-u", "root", containerID, "sh", "-c", boundedInContainerScript, "sh", strconv.Itoa(seconds), gitHubCLIInstallScript}
}
