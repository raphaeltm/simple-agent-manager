package bootstrap

import (
	"context"
	"errors"
	"log/slog"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/cache"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/container"
)

// restoreDevcontainerCache fetches the repository's stored devcontainer image. It never fails
// a workspace: without an image the build starts from scratch.
func restoreDevcontainerCache(ctx context.Context, cfg *config.Config, state ProvisionState, reporter *bootlog.Reporter) *cache.Build {
	if state.DevcontainerCache == nil {
		return nil
	}
	if devcontainerWasCreated(ctx, cfg) {
		return nil // The CLI starts the existing container again, so nothing will be built or stored.
	}
	reporter.Log("devcontainer_cache", "started", "Looking for a stored devcontainer image")
	build, err := state.DevcontainerCache.Restore(ctx, cache.Scope{
		WorkspaceID: cfg.WorkspaceID,
		ProjectID:   cfg.ProjectID,
		Repository:  cfg.Repository,
		ConfigName:  state.DevcontainerConfigName,
	})
	switch {
	case err != nil:
		slog.Warn("Devcontainer cache unavailable, building without it", "workspaceId", cfg.WorkspaceID, "error", err)
		reporter.Log("devcontainer_cache", "failed", "Stored devcontainer image unavailable, building without it")
	case build == nil:
		reporter.Log("devcontainer_cache", "completed", "The devcontainer cache is turned off")
	case build.Hit():
		reporter.Log("devcontainer_cache", "completed", "Using the stored devcontainer image")
	default:
		reporter.Log("devcontainer_cache", "completed", "No stored devcontainer image yet")
	}
	return build
}

// runRepoDevcontainerUp runs `devcontainer up` for the repo's own config. If the build fails
// or times out with the stored image before a container exists, it runs once more without that
// image, so a bad image costs time and never the repo's devcontainer.
//
// Both builds and the caller's fallback to the default image share the provisioning deadline. The
// first build may use a third of what is left and the second two thirds, each at most
// DevcontainerBuildTimeout, so the fallback keeps at least two ninths. With the default 30-minute
// deadline that is 10 minutes, 13 minutes and over 6 minutes.
func runRepoDevcontainerUp(ctx context.Context, cfg *config.Config, args []string, build *cache.Build) (output []byte, timedOut bool, err error) {
	run := func(parent context.Context, args []string) {
		buildCtx, cancel := devcontainerBuildContext(parent, cfg)
		defer cancel()
		cmd, cmdErr := devcontainerCLI(buildCtx, cfg, args...)
		if cmdErr != nil {
			output, err, timedOut = nil, cmdErr, false
			return
		}
		output, err = cmd.CombinedOutput()
		timedOut = buildCtx.Err() == context.DeadlineExceeded
	}
	source := build.CacheFrom()
	if source != "" {
		// On a node whose devcontainer CLI runs as the Docker user, the client reads the restored
		// cache itself, so that user must be able to reach and read it. Build without it rather
		// than fail.
		var grantErr error
		if cfg.Docker.Rootless() && build.Dir() == "" {
			grantErr = errors.New("the restored cache has no folder")
		} else {
			grantErr = openFolderToDevcontainerUser(cfg, filepath.Dir(build.Dir()))
		}
		if grantErr == nil {
			grantErr = grantToDevcontainerUser(cfg, build.Dir())
		}
		if grantErr == nil {
			// buildx locks the cache before importing it, and skips the cache (still exiting 0)
			// if it cannot; the folder itself stays read-only.
			grantErr = grantLockFileToDevcontainerUser(cfg, filepath.Join(build.Dir(), "index.json.lock"))
		}
		if grantErr != nil {
			slog.Warn("Cannot give the restored devcontainer cache to the Docker user; building without it",
				"workspaceId", cfg.WorkspaceID, "error", grantErr)
			build.Release()
			source = ""
		}
	}
	if source == "" {
		run(ctx, args)
		return output, timedOut, err
	}

	firstCtx, cancelFirst := withShareOfDeadline(ctx, 1.0/3)
	defer cancelFirst()
	run(firstCtx, append(append([]string{}, args...), "--cache-from", source))
	build.Release()
	if err == nil || devcontainerWasCreated(ctx, cfg) {
		return output, timedOut, err
	}
	slog.Warn("Devcontainer build failed with the stored image, retrying without it",
		"workspaceId", cfg.WorkspaceID, "error", err, "timedOut", timedOut, "output", strings.TrimSpace(string(output)))
	build.Reject()
	retryCtx, cancelRetry := withShareOfDeadline(ctx, 2.0/3)
	defer cancelRetry()
	run(retryCtx, args)
	return output, timedOut, err
}

// withShareOfDeadline limits a step to a share of the time left before the parent's deadline.
func withShareOfDeadline(parent context.Context, share float64) (context.Context, context.CancelFunc) {
	deadline, ok := parent.Deadline()
	if !ok {
		return context.WithCancel(parent)
	}
	return context.WithTimeout(parent, time.Duration(float64(time.Until(deadline))*share))
}

// devcontainerWasCreated reports whether the build got as far as creating a container, running
// or not. After that point a failure comes from the repo's own setup, not from the image cache.
// When it cannot tell, it says yes, so that nothing is built twice.
func devcontainerWasCreated(ctx context.Context, cfg *config.Config) bool {
	output, err := exec.CommandContext(ctx, container.DockerCLIPath(), "ps", "-aq", "--filter",
		"label="+cfg.ContainerLabelKey+"="+cfg.ContainerLabelValue).Output()
	if err != nil {
		slog.Warn("Cannot tell whether the devcontainer was created", "workspaceId", cfg.WorkspaceID, "error", err)
		return true
	}
	return strings.TrimSpace(string(output)) != ""
}

// saveDevcontainerCache stores the built image in the background.
func saveDevcontainerCache(cfg *config.Config, build *cache.Build) {
	if build == nil {
		return
	}
	workspaceID, labelKey, labelValue := cfg.WorkspaceID, cfg.ContainerLabelKey, cfg.ContainerLabelValue
	go func() {
		// The save outlives provisioning on purpose; Save bounds itself with the upload timeout.
		if err := build.Save(context.Background(), labelKey, labelValue); err != nil {
			slog.Warn("Devcontainer cache not saved", "workspaceId", workspaceID, "error", err)
		}
	}()
}
