package acp

import (
	"context"
	"fmt"
	"log/slog"
	"os/exec"
	"time"
)

// ensureAgentInstalled checks if the ACP adapter binary exists and installs it
// on-demand if missing.
func (h *SessionHost) ensureAgentInstalled(ctx context.Context, info agentCommandInfo) error {
	if info.verifyOnly {
		if err := h.verifyCodexRuntime(ctx, info); err != nil {
			h.releaseCodexRuntimeSelection()
			return codexRuntimeUnavailable(err)
		}
		return nil
	}
	if info.installCmd == "" {
		return nil
	}
	// Standalone / cf-container mode configures a custom ProcessLauncher and has
	// no devcontainer ContainerResolver. Install the ACP adapter locally (same
	// hardcoded install script) instead of via docker exec.
	if h.config.ProcessLauncher != nil {
		h.broadcastAgentStatus(StatusInstalling, info.command, "")
		return installAgentBinaryLocal(ctx, info)
	}

	containerID, err := h.config.ContainerResolver()
	if err != nil {
		return fmt.Errorf("failed to discover devcontainer: %w", err)
	}

	// installAgentBinary handles the "already installed" fast path internally
	// (with and without mutex), so we skip the redundant `which` check here
	// and just broadcast the installing status before delegating.
	h.broadcastAgentStatus(StatusInstalling, info.command, "")
	network := func() error { return installAgentBinary(ctx, containerID, info) }
	spec, ok := npmAgentCopy(info)
	if !ok {
		return network()
	}
	dockerPath, err := trustedDockerClient()
	if err != nil {
		slog.Warn("Agent copies are not used; installing from the network", "agent", spec.agent, "error", err)
		return network()
	}
	return h.installWithCopy(ctx, agentInstallTarget{
		dockerPath: dockerPath, containerID: containerID, spec: spec, network: network,
		installed: func() error {
			return exec.CommandContext(ctx, dockerPath, "exec", containerID, "sh", "-c", agentInstalledCheckScript(info)).Run()
		},
	})
}

// installWithCopy records how the container got its agent and how long that took.
func (h *SessionHost) installWithCopy(ctx context.Context, target agentInstallTarget) error {
	started := time.Now()
	source, err := h.config.AgentCopies.ensure(ctx, target)
	if err != nil {
		return err
	}
	if source != agentSourcePresent {
		h.reportLifecycle("info", "Agent installed", map[string]interface{}{
			"agent": target.spec.agent, "source": source, "durationMs": time.Since(started).Milliseconds(),
		})
	}
	return nil
}
