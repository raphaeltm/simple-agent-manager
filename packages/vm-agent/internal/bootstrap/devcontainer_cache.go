package bootstrap

import (
	"context"
	"log/slog"
	"os/exec"
	"strings"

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
	if _, err := findDevcontainerID(ctx, cfg); err == nil {
		return nil // Already running: nothing will be built.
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
func runRepoDevcontainerUp(ctx context.Context, cfg *config.Config, args []string, build *cache.Build) (output []byte, timedOut bool, err error) {
	run := func(args []string) {
		buildCtx, cancel := devcontainerBuildContext(ctx, cfg)
		defer cancel()
		output, err = exec.CommandContext(buildCtx, "devcontainer", args...).CombinedOutput()
		timedOut = buildCtx.Err() == context.DeadlineExceeded
	}
	source := build.CacheFrom()
	if source == "" {
		run(args)
		return output, timedOut, err
	}

	run(append(append([]string{}, args...), "--cache-from", source))
	build.Release()
	if err == nil || ctx.Err() != nil || devcontainerWasCreated(ctx, cfg) {
		return output, timedOut, err
	}
	slog.Warn("Devcontainer build failed with the stored image, retrying without it",
		"workspaceId", cfg.WorkspaceID, "error", err, "timedOut", timedOut, "output", strings.TrimSpace(string(output)))
	build.Reject()
	run(args)
	return output, timedOut, err
}

// devcontainerWasCreated reports whether the build got as far as creating a container, running
// or not. After that point a failure comes from the repo's own setup, not from the image cache.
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
