package acp

import (
	"context"
	"fmt"
	"log/slog"
	"os/exec"
	"strings"
)

// agentScriptRunner runs a shell script where the agent is installed: in the
// devcontainer (docker exec as root) or, in standalone mode, locally.
type agentScriptRunner func(ctx context.Context, script string) ([]byte, error)

func localAgentScriptRunner(ctx context.Context, script string) ([]byte, error) {
	return exec.CommandContext(ctx, localShellPath, "-c", script).CombinedOutput()
}

func containerAgentScriptRunner(containerID string) agentScriptRunner {
	return func(ctx context.Context, script string) ([]byte, error) {
		// Runs as root in the devcontainer, so execute only a Docker client no
		// other user can replace.
		dockerPath, err := trustedDockerClient()
		if err != nil {
			return nil, err
		}
		return exec.CommandContext(ctx, dockerPath, "exec", "-u", "root", containerID, "sh", "-c", script).CombinedOutput()
	}
}

// patchAgentBinary applies an agent's in-place patch once its adapter is known
// to be runnable. It is best-effort by design: a failure leaves the unpatched
// adapter running, which reports its own version and so keeps only the
// features gated on the patch (Claude steering) off. It needs no network and
// is a read-only checksum check once applied, so it runs on every start and an
// existing stock install is upgraded in place without a reinstall.
func patchAgentBinary(ctx context.Context, info agentCommandInfo, run agentScriptRunner) {
	if info.patchCmd == "" {
		return
	}
	if output, err := run(ctx, info.patchCmd); err != nil {
		slog.Warn("Agent patch failed; running the unpatched adapter",
			"command", info.command, "error", err, "output", strings.TrimSpace(string(output)))
	}
}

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
		if err := installAgentBinaryLocal(ctx, info); err != nil {
			return err
		}
		patchAgentBinary(ctx, info, localAgentScriptRunner)
		return nil
	}

	containerID, err := h.config.ContainerResolver()
	if err != nil {
		return fmt.Errorf("failed to discover devcontainer: %w", err)
	}

	// installAgentBinary handles the "already installed" fast path internally
	// (with and without mutex), so we skip the redundant `which` check here
	// and just broadcast the installing status before delegating.
	h.broadcastAgentStatus(StatusInstalling, info.command, "")
	if err := installAgentBinary(ctx, containerID, info); err != nil {
		return err
	}
	patchAgentBinary(ctx, info, containerAgentScriptRunner(containerID))
	return nil
}
