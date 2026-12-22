package acp

import (
	"context"
	"fmt"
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
	return installAgentBinary(ctx, containerID, info)
}
