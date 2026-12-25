package bootstrap

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os/exec"
	"strings"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/gitrepo"
)

// cloneWorkspaceRepository clones cloneBranch and checks out branch, leaving
// origin without embedded credentials.
func cloneWorkspaceRepository(ctx context.Context, cfg *config.Config, repoURL, cloneURL, cloneToken, cloneBranch, branch string) error {
	// Never add --single-branch: a single-branch clone has no
	// refs/remotes/origin/HEAD, which session snapshots use to leave
	// default-branch history out of the WIP bundle
	// (internal/server/session_snapshot_bundle.go).
	args := []string{"clone"}
	if cfg.StandaloneCloneFilter != "" {
		args = append(args, "--filter="+cfg.StandaloneCloneFilter)
	}
	args = append(args, "--branch", cloneBranch, cloneURL, cfg.WorkspaceDir)
	output, err := exec.CommandContext(ctx, gitBinaryPath, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("git clone failed: %w: %s", err, redactCloneCredentials(string(output), cloneURL, cloneToken))
	}
	// A remote without partial-clone support only warns and sends everything.
	if warnings := gitrepo.CloneWarnings(string(output)); warnings != "" {
		slog.Warn("Clone completed with git warnings", "repository", cfg.Repository, "cloneFilter", cfg.StandaloneCloneFilter,
			"warnings", redactCloneCredentials(warnings, cloneURL, cloneToken))
	}

	// Persist origin without embedded credentials.
	output, err = exec.CommandContext(ctx, gitBinaryPath, "-C", cfg.WorkspaceDir, "remote", "set-url", "origin", repoURL).CombinedOutput()
	if err != nil {
		return fmt.Errorf("failed to sanitize repository origin URL: %w: %s", err, strings.TrimSpace(string(output)))
	}

	if err := createCheckoutBranch(ctx, cfg.WorkspaceDir, cloneBranch, branch, repoURL, cloneURL); err != nil {
		return errors.New(redactCloneCredentials(err.Error(), cloneURL, cloneToken))
	}
	return nil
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
