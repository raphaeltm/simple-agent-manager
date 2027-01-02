package bootstrap

import (
	"context"
	"errors"
	"fmt"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/gitrepo"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func ensureRepositoryReady(ctx context.Context, cfg *config.Config, state *bootstrapState, volumeName string) error {
	if cfg.Repository == "" {
		slog.Info("Repository is empty, skipping clone step")
		return nil
	}

	u, err := devcontainerUserFor(cfg)
	if err != nil {
		return err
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
	unfinished := unfinishedCloneFile(cfg.WorkspaceDir)
	_, gitErr := os.Stat(gitDir)
	_, unfinishedErr := os.Lstat(unfinished)
	if gitErr == nil && os.IsNotExist(unfinishedErr) {
		slog.Info("Repository already present, skipping clone", "workspaceDir", cfg.WorkspaceDir)
	} else {
		if err := os.MkdirAll(filepath.Dir(cfg.WorkspaceDir), 0o755); err != nil {
			return fmt.Errorf("failed to create workspace parent directory: %w", err)
		}
		if err := os.WriteFile(unfinished, nil, 0o600); err != nil {
			return fmt.Errorf("failed to note that the clone has begun: %w", err)
		}

		if err := clearWorkspaceDirForClone(cfg.WorkspaceDir); err != nil {
			return fmt.Errorf("failed to clean workspace directory: %w", err)
		}

		if err := prepareFreshCheckoutUser(cfg, u); err != nil {
			return fmt.Errorf("prepare checkout account: %w", err)
		}

		slog.Info("Cloning repository", "repository", cfg.Repository, "branch", cloneBranch, "checkoutBranch", branch, "workspaceDir", cfg.WorkspaceDir)
		if err := cloneWorkspaceRepository(ctx, cfg, repoURL, cloneURL, cloneToken, cloneBranch, branch); err != nil {
			// A filtered clone downloads file contents in a second request, so a
			// dropped connection can leave .git without its files. The check above
			// would take that for a finished clone on the next attempt.
			if clearErr := clearWorkspaceDirForClone(cfg.WorkspaceDir); clearErr != nil {
				slog.Warn("Failed to clear workspace directory after clone failure", "workspaceDir", cfg.WorkspaceDir, "error", clearErr)
			}
			return err
		}
		// Left behind, it would have the next start clone over the work done until then.
		if err := os.Remove(unfinished); err != nil {
			return fmt.Errorf("failed to note that the clone has finished: %w", err)
		}

		// Initialize same-org GitHub submodules using the multi-repo scoped token.
		// Best-effort: submodule access depends on the project's Repository Access
		// selection, so failures here must not block the primary clone.
		initSubmodules(ctx, cfg, cfg.WorkspaceDir, cloneToken)
	}

	gitrepo.ConfigureInternalRemoteWith(cfg.InternalGitURL, func(args ...string) (string, error) {
		cmd, err := hostGitCommand(ctx, cfg, append([]string{"-C", cfg.WorkspaceDir}, args...)...)
		if err != nil {
			return "", err
		}
		out, err := cmd.Output()
		return string(out), err
	})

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
func initSubmodules(ctx context.Context, cfg *config.Config, workspaceDir, token string) {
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
			"-c", "credential.helper=",
			"-c", fmt.Sprintf("url.%s.insteadOf=https://github.com/", tokenHTTPS),
			"-c", fmt.Sprintf("url.%s.insteadOf=git@github.com:", tokenHTTPS),
			"-c", fmt.Sprintf("url.%s.insteadOf=ssh://git@github.com/", tokenHTTPS),
		)
	}
	args = append(args, "submodule", "update", "--init", "--recursive")

	// NOSONAR - git is resolved from the controlled VM-agent PATH, identical to the
	// accepted clone/remote exec calls above; arguments are not attacker-controlled.
	cmd, err := hostGitCommand(ctx, cfg, args...)
	if err != nil {
		slog.Warn("Cannot start submodule Git", "error", err)
		return
	}
	output, err := cmd.CombinedOutput()
	if err != nil {
		slog.Warn("Submodule initialization failed (non-fatal)",
			"error", err,
			"output", redactSecret(strings.TrimSpace(string(output)), token))
		return
	}
	slog.Info("Submodules initialized", "workspaceDir", workspaceDir)
}

// createCheckoutBranch checks out checkoutBranch, tracking origin's copy when one
// exists. In a filtered clone that checkout downloads the branch's files, and
// origin no longer carries credentials, so cloneURL stands in for repoURL for
// that one command.
func createCheckoutBranch(ctx context.Context, cfg *config.Config, workspaceDir, cloneBranch, checkoutBranch, repoURL, cloneURL string) error {
	if cloneBranch == checkoutBranch {
		return nil
	}
	remoteRef := "refs/remotes/origin/" + checkoutBranch
	cmd, err := hostGitCommand(ctx, cfg, "-C", workspaceDir, "show-ref", "--verify", "--quiet", remoteRef)
	if err != nil {
		return err
	}
	if err := cmd.Run(); err == nil {
		cmd, err = authenticatedGitCommand(ctx, cfg, repoURL, cloneURL, "-C", workspaceDir, "checkout", "--track", "-b", checkoutBranch, "origin/"+checkoutBranch)
		if err != nil {
			return err
		}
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
	cmd, err = hostGitCommand(ctx, cfg, "-C", workspaceDir, "checkout", "-b", checkoutBranch)
	if err != nil {
		return err
	}
	output, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("failed to create checkout branch %q from %q: %w: %s", checkoutBranch, cloneBranch, err, strings.TrimSpace(string(output)))
	}
	return nil
}
