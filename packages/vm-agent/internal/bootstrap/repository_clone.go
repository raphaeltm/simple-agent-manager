package bootstrap

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/gitrepo"
)

var dockerBinaryPath = "/usr/bin/docker" // Tests replace it.

// cloneWorkspaceRepository clones cloneBranch and checks out branch.
func cloneWorkspaceRepository(ctx context.Context, cfg *config.Config, repoURL, cloneURL, cloneToken, cloneBranch, branch string) error {
	// Never add --single-branch: a single-branch clone has no
	// refs/remotes/origin/HEAD, which session snapshots use to leave
	// default-branch history out of the WIP bundle
	// (internal/server/session_snapshot_bundle.go).
	args := []string{"clone"}
	if parsed, err := url.Parse(repoURL); err == nil && cfg.StandaloneCloneFilter != "" && gitrepo.CloneFilterSpeedsUp(parsed.Host) {
		args = append(args, "--filter="+cfg.StandaloneCloneFilter)
	}
	args = append(args, "--branch", cloneBranch, repoURL, cfg.WorkspaceDir)
	cmd, err := authenticatedGitCommand(ctx, cfg, repoURL, cloneURL, args...)
	if err != nil {
		return err
	}
	raw, err := cmd.CombinedOutput()
	output := redactCloneCredentials(string(raw), cloneURL, cloneToken)
	if err != nil {
		return fmt.Errorf("git clone failed: %w: %s", err, output)
	}
	// A remote without partial-clone support only warns and sends everything.
	if warnings := gitrepo.CloneWarnings(output); warnings != "" {
		slog.Warn("Clone completed with git warnings", "repository", cfg.Repository, "cloneFilter", cfg.StandaloneCloneFilter,
			"warnings", warnings)
	}

	if err := createCheckoutBranch(ctx, cfg, cfg.WorkspaceDir, cloneBranch, branch, repoURL, cloneURL); err != nil {
		return errors.New(redactCloneCredentials(err.Error(), cloneURL, cloneToken))
	}
	return nil
}

// ensureContainerGitCanUseClone makes a clone without old file contents usable for the git in the
// devcontainer. Which version that is, is known only now that the container runs.
func ensureContainerGitCanUseClone(ctx context.Context, cfg *config.Config, state *bootstrapState) error {
	if cfg.Repository == "" || cfg.ContainerWorkDir == "" {
		return nil
	}
	containerID, err := findDevcontainerID(ctx, cfg)
	if err != nil {
		slog.Warn("Could not check whether git in the devcontainer supports partial clones", "error", err)
		return nil
	}
	containerGit := containerRepositoryGit(ctx, cfg, containerID)
	err = gitrepo.SupportOldGitInPartialClone(containerGit)
	if errors.Is(err, gitrepo.ErrGitNeedsFullClone) {
		slog.Info("Downloading old file contents for the git in the devcontainer", "containerID", containerID, "reason", err)
		return completeClone(ctx, cfg, state, containerGit, func(packs string) error {
			if !cfg.ContainerMode {
				return nil // The container uses the VM's directory itself.
			}
			// Not `docker cp`: that would give the pack directory to root, and the workspace user has to
			// write there.
			if output, err := exec.CommandContext(ctx, dockerBinaryPath, "run", "--rm", "--volumes-from", containerID, "-v", packs+":/src:ro",
				"alpine:latest", "sh", "-c", `cp /src/* "$1"`, "sh", cfg.ContainerWorkDir+"/.git/objects/pack").CombinedOutput(); err != nil {
				return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(output)))
			}
			return nil
		})
	}
	if err != nil {
		slog.Warn("Could not check whether git in the devcontainer supports partial clones", "containerID", containerID, "error", err)
	}
	return nil
}

// completeClone downloads what a filtered clone left out with the VM's own git, and hands the result to
// the container's repository. It fails rather than leave a repository in which a checkout by an old git
// reports success while files are missing.
func completeClone(ctx context.Context, cfg *config.Config, state *bootstrapState, containerGit func(...string) (string, error), copyPacks func(string) error) error {
	token := ""
	if state != nil {
		token = state.GitHubToken
	}
	repoURL := normalizeRepoURL(firstNonEmptyString(cfg.CloneURL, cfg.Repository))
	cloneURL, err := withGitToken(repoURL, token, cfg)
	if err != nil {
		return fmt.Errorf("prepare clone URL: %w", err)
	}
	git := func(input string, eachLine func(string), args ...string) error {
		cmd, err := authenticatedGitCommand(ctx, cfg, repoURL, cloneURL, append([]string{"-C", cfg.WorkspaceDir}, args...)...)
		if err != nil {
			return err
		}
		cmd.Stdin = strings.NewReader(input)
		var stderr strings.Builder
		cmd.Stderr = &stderr
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			return err
		}
		if err := cmd.Start(); err != nil {
			return err
		}
		lines := bufio.NewScanner(stdout)
		for lines.Scan() {
			eachLine(lines.Text())
		}
		if err := errors.Join(lines.Err(), cmd.Wait()); err != nil {
			return fmt.Errorf("%w: %s", err, redactCloneCredentials(stderr.String(), cloneURL, token))
		}
		return nil
	}
	ignore := func(string) {}
	// The limit makes git keep a small download as a pack too, which is what copyPacks copies. Without
	// maintenance no background process replaces those packs meanwhile. Submodules were cloned in full.
	fetch := []string{"-c", "fetch.unpackLimit=1", "-c", "maintenance.auto=false", "-c", "gc.auto=0",
		"fetch", "--refetch", "--no-filter", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap="}
	// This can run long after the clone, when the remote has moved on. So leave the refs of the clone as
	// they are, and then download what only they still need.
	if err := git("", ignore, append(fetch, "--prune", "origin", "+refs/heads/*:refs/sam/full/heads/*", "+refs/tags/*:refs/sam/full/tags/*")...); err != nil {
		return fmt.Errorf("download old file contents for the old git in the devcontainer: %w", err)
	}
	var missing strings.Builder // Of a very long list of objects, only these are kept.
	if err := git("", func(line string) {
		if id, ok := strings.CutPrefix(line, "?"); ok {
			missing.WriteString(id + "\n")
		}
	}, "rev-list", "--objects", "--no-object-names", "--all", "--missing=print"); err != nil {
		return fmt.Errorf("list missing file contents: %w", err)
	}
	if missing.Len() > 0 {
		if err := git(missing.String(), ignore, append(fetch, "--stdin", "origin")...); err != nil {
			return fmt.Errorf("download file contents of replaced history: %w", err)
		}
	}
	if err := copyPacks(filepath.Join(cfg.WorkspaceDir, ".git", "objects", "pack")); err != nil {
		return fmt.Errorf("copy old file contents into the devcontainer: %w", err)
	}
	// It is a full clone from here on. Git before 2.7 refuses every command in a repository with format
	// version 1, which only a filter or an extension needs. It writes the config only when the file is named.
	config := func(args ...string) (string, error) {
		return containerGit(append([]string{"config", "--file", ".git/config"}, args...)...)
	}
	_, _ = config("--unset", "extensions.partialClone") // Set if the container had git 2.17 to 2.23 before.
	if extensions, _ := config("--get-regexp", `^extensions\.`); strings.TrimSpace(extensions) == "" {
		if _, err := config("core.repositoryformatversion", "0"); err != nil {
			return fmt.Errorf("reset the repository format in the devcontainer: %w", err)
		}
	}
	// The container can have fetched history that the VM's clone never had and the remote no longer has.
	// A git this old stops at the first missing file. A newer git can still use the clone then.
	if _, err := containerGit("rev-list", "--objects", "--all", "--quiet"); err != nil {
		return fmt.Errorf("files of older commits are missing, which needs git 2.17 or newer in the devcontainer: %w", err)
	}
	_, _ = config("--unset", "remote.origin.partialclonefilter") // An earlier attempt may have removed it.
	// Last, because the next start repairs the clone only while it is marked as filtered.
	if _, err := config("--unset", "remote.origin.promisor"); err != nil {
		return fmt.Errorf("mark the clone in the devcontainer as complete: %w", err)
	}
	return nil
}

// authenticatedGitCommand runs git so that it uses cloneURL, which carries the token, wherever it would
// use repoURL. Git saves repoURL as origin, so the token never reaches the disk, also not when a clone
// is interrupted. Not `git -c`: that splits at the first "=", which Artifacts tokens contain.
func authenticatedGitCommand(ctx context.Context, cfg *config.Config, repoURL, cloneURL string, args ...string) (*exec.Cmd, error) {
	cmd, err := hostGitCommand(ctx, cfg, args...)
	if err != nil {
		return nil, err
	}
	// An ordinary account may have a global credential store, and a reused
	// checkout may name a local one. Git approves URL credentials after a
	// successful fetch; never let those helpers persist SAM's scoped token.
	// An empty helper resets the helper list, without disabling repository hooks.
	if cloneURL != repoURL {
		cmd.Env = append(cmd.Env,
			"GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=credential.helper", "GIT_CONFIG_VALUE_0=",
			"GIT_CONFIG_KEY_1=url."+cloneURL+".insteadOf", "GIT_CONFIG_VALUE_1="+repoURL)
	} else {
		// With no injected credentials, keep existing user authentication helpers.
		cmd.Env = append(cmd.Env, "GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=url."+cloneURL+".insteadOf", "GIT_CONFIG_VALUE_0="+repoURL)
	}
	return cmd, nil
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
