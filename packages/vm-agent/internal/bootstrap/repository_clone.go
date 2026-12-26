package bootstrap

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"strings"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/gitrepo"
)

// cloneWorkspaceRepository clones cloneBranch and checks out branch.
func cloneWorkspaceRepository(ctx context.Context, cfg *config.Config, repoURL, cloneURL, cloneToken, cloneBranch, branch string) error {
	// Never add --single-branch: a single-branch clone has no
	// refs/remotes/origin/HEAD, which session snapshots use to leave
	// default-branch history out of the WIP bundle
	// (internal/server/session_snapshot_bundle.go).
	args := []string{"clone"}
	if cfg.StandaloneCloneFilter != "" {
		args = append(args, "--filter="+cfg.StandaloneCloneFilter)
	}
	args = append(args, "--branch", cloneBranch, repoURL, cfg.WorkspaceDir)
	raw, err := authenticatedGitCommand(ctx, repoURL, cloneURL, args...).CombinedOutput()
	output := redactCloneCredentials(string(raw), cloneURL, cloneToken)
	if err != nil {
		return fmt.Errorf("git clone failed: %w: %s", err, output)
	}
	// A remote without partial-clone support only warns and sends everything.
	if warnings := gitrepo.CloneWarnings(output); warnings != "" {
		slog.Warn("Clone completed with git warnings", "repository", cfg.Repository, "cloneFilter", cfg.StandaloneCloneFilter,
			"warnings", warnings)
	}

	if err := createCheckoutBranch(ctx, cfg.WorkspaceDir, cloneBranch, branch, repoURL, cloneURL); err != nil {
		return errors.New(redactCloneCredentials(err.Error(), cloneURL, cloneToken))
	}
	return nil
}

// authenticatedGitCommand runs git so that it uses cloneURL, which carries the token, wherever it would
// use repoURL. Git saves repoURL as origin, so the token never reaches the disk, also not when a clone
// is interrupted. Not `git -c`: that splits at the first "=", which Artifacts tokens contain.
func authenticatedGitCommand(ctx context.Context, repoURL, cloneURL string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, gitBinaryPath, args...)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=url."+cloneURL+".insteadOf", "GIT_CONFIG_VALUE_0="+repoURL)
	// Git's download helper outlives a git that is stopped at the deadline, and holds the output open.
	cmd.WaitDelay = config.DefaultSessionSnapshotProgressReportTimeout
	return cmd
}

// redactCloneCredentials removes the clone token from git output, both raw and
// as URL-escaped inside cloneURL.
func redactCloneCredentials(output, cloneURL, token string) string {
	output = redactSecret(strings.TrimSpace(output), token)
	if parsed, err := url.Parse(cloneURL); err == nil && parsed.User != nil {
		output = redactSecret(output, parsed.User.String())
	}
	return output
}
