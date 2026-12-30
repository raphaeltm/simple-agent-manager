package acp

import (
	"context"
	"fmt"
	"github.com/workspace/vm-agent/internal/aptlock"
	"log/slog"
	"os/exec"
	"strings"
)

var agentInstallGate = make(chan struct{}, 1)

func acquireAgentInstall(ctx context.Context) (func(), error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case agentInstallGate <- struct{}{}:
		return func() { <-agentInstallGate }, nil
	}
}

// installAgentBinary checks if the agent command exists in the given container
// and installs it via the provided installCmd if missing. The install runs as
// root to ensure permissions for system-level package installs. Returns nil if
// the binary was already present or was installed successfully.
//
// A package-level gate serializes installs so that concurrent SelectAgent
// calls do not race on npm global installs (which causes ENOTEMPTY errors).
// The fast-path `which` check runs without the gate; only the slow install
// path acquires it, with a double-check after acquisition.
func installAgentBinary(ctx context.Context, containerID string, info agentCommandInfo) error {
	// Fast path: check without gate — avoids contention when already installed.
	checkScript := agentInstalledCheckScript(info)
	checkArgs := []string{"exec", containerID, "sh", "-c", checkScript}
	checkCmd := exec.CommandContext(ctx, "docker", checkArgs...)
	if err := checkCmd.Run(); err == nil {
		slog.Info("Agent binary is already installed", "command", info.command)
		return nil
	}

	// Slow path: acquire gate to serialize installs.
	releaseInstall, err := acquireAgentInstall(ctx)
	if err != nil {
		return err
	}
	defer releaseInstall()

	// Bail out if context was cancelled while waiting for the gate.
	if ctx.Err() != nil {
		return ctx.Err()
	}

	// Double-check after acquiring gate — another goroutine may have installed it.
	recheckCmd := exec.CommandContext(ctx, "docker", checkArgs...)
	if err := recheckCmd.Run(); err == nil {
		slog.Info("Agent binary was installed by another goroutine", "command", info.command)
		return nil
	}

	slog.Info("Agent binary not found in container, installing", "command", info.command)

	// For npm-based installs, clean up stale partial install directories left
	// by previous failed npm installs. npm renames the target directory to a temp
	// name (with random suffix) during install; if the install fails, these
	// directories can block subsequent installs with ENOTEMPTY.
	if info.isNpmBased {
		cleanupScript := fmt.Sprintf(
			`rm -rf /usr/local/lib/node_modules/.%s-* /usr/local/lib/node_modules/*/.%s-* /usr/local/share/nvm/versions/node/*/lib/node_modules/.%s-* /usr/local/share/nvm/versions/node/*/lib/node_modules/*/.%s-* 2>/dev/null; true`,
			info.command, info.command, info.command, info.command,
		)
		cleanupArgs := []string{"exec", "-u", "root", containerID, "sh", "-c", cleanupScript}
		cleanupCmd := exec.CommandContext(ctx, "docker", cleanupArgs...)
		_ = cleanupCmd.Run() // best-effort cleanup
	}

	// For npm-based agents, ensure npm is available before running the install.
	// Non-npm agents (e.g., pip-based) handle their own prerequisites in installCmd.
	installScript := agentInstallScript(info)

	installArgs := []string{"exec", "-u", "root", containerID, "sh", "-c", installScript}
	installCmd := exec.CommandContext(ctx, "docker", installArgs...)
	output, err := installCmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("install command failed: %w: %s", err, strings.TrimSpace(string(output)))
	}

	slog.Info("Agent binary installed successfully", "command", info.command)
	return nil
}

// installAgentBinaryLocal installs the ACP adapter binary in the LOCAL process
// namespace (standalone / cf-container mode), mirroring installAgentBinary but
// without docker exec. In standalone mode the vm-agent runs INSIDE the container,
// so agents are installed and spawned in the same filesystem/PID namespace and
// resolved via the vm-agent's own $PATH (see startLocalProcess). The install
// script is the same hardcoded literal from getAgentCommandInfo — never derived
// from external input.
func installAgentBinaryLocal(ctx context.Context, info agentCommandInfo) error {
	// Fast path: check without gate. exec.LookPath matches how startLocalProcess
	// resolves the command, so this is the correct "already installed" check.
	if err := exec.CommandContext(ctx, localShellPath, "-c", agentInstalledCheckScript(info)).Run(); err == nil {
		slog.Info("Agent binary is already installed (local)", "command", info.command)
		return nil
	}

	// Slow path: acquire gate to serialize installs (shared with docker path).
	releaseInstall, err := acquireAgentInstall(ctx)
	if err != nil {
		return err
	}
	defer releaseInstall()

	// Bail out if context was cancelled while waiting for the gate.
	if ctx.Err() != nil {
		return ctx.Err()
	}

	// Double-check after acquiring gate — another goroutine may have installed it.
	if err := exec.CommandContext(ctx, localShellPath, "-c", agentInstalledCheckScript(info)).Run(); err == nil {
		slog.Info("Agent binary was installed by another goroutine (local)", "command", info.command)
		return nil
	}

	slog.Info("Agent binary not found locally, installing", "command", info.command)

	// For npm-based installs, clean up stale partial install directories left
	// by previous failed npm installs (same rationale as the docker path).
	if info.isNpmBased {
		cleanupScript := fmt.Sprintf(
			`rm -rf /usr/local/lib/node_modules/.%s-* /usr/local/lib/node_modules/*/.%s-* /usr/local/share/nvm/versions/node/*/lib/node_modules/.%s-* /usr/local/share/nvm/versions/node/*/lib/node_modules/*/.%s-* 2>/dev/null; true`,
			info.command, info.command, info.command, info.command,
		)
		cleanupCmd := exec.CommandContext(ctx, localShellPath, "-c", cleanupScript)
		_ = cleanupCmd.Run() // best-effort cleanup
	}

	installScript := agentInstallScript(info)
	installCmd := exec.CommandContext(ctx, localShellPath, "-c", installScript)
	output, err := installCmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("local install command failed: %w: %s", err, strings.TrimSpace(string(output)))
	}

	slog.Info("Agent binary installed successfully (local)", "command", info.command)
	return nil
}

func agentInstallScript(info agentCommandInfo) string {
	if !info.isNpmBased {
		return info.installCmd
	}
	return fmt.Sprintf(
		`node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"; { which npm >/dev/null 2>&1 && [ "$node_major" -ge 22 ]; } || { %srm -f /etc/apt/sources.list.d/github-cli.list /etc/apt/keyrings/githubcli-archive-keyring.gpg; apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs npm && npm install -g n && n 22 && hash -r; }; %s%s`,
		// The lock keeps this apt run from overlapping the background GitHub CLI install,
		// which writes the apt source removed here (aptlock). It is released before the
		// agent's own npm install, which does not touch apt.
		aptlock.Prelude,
		aptlock.Release,
		info.installCmd,
	)
}

// The ACP adapter bundles its own Claude SDK. Checking only the companion CLI
// accepts obsolete SDKs even after `claude update`; validate both install surfaces.
// Only the pinned adapter build passes, so an older install is reinstalled.
func claudeCodeVersionCheckCommand() string {
	minParts := strings.Split(claudeCodeMinVersion, ".")
	if len(minParts) != 3 {
		panic("claudeCodeMinVersion must use major.minor.patch")
	}
	return fmt.Sprintf(
		`[ "$(claude-agent-acp --version 2>/dev/null)" = "%s" ] && command -v claude >/dev/null 2>&1 && version="$(claude --version 2>/dev/null | sed -n 's/.*\([0-9][0-9]*\)\.\([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2 \3/p' | head -n 1)" && set -- $version && [ "$#" -eq 3 ] && { [ "$1" -gt %s ] || { [ "$1" -eq %s ] && { [ "$2" -gt %s ] || { [ "$2" -eq %s ] && [ "$3" -ge %s ]; }; }; }; }`,
		strings.TrimPrefix(claudeACPInstallPackage, claudeACPAdapterName+"@"),
		minParts[0],
		minParts[0],
		minParts[1],
		minParts[1],
		minParts[2],
	)
}

func codexVersionCheckCommand() string {
	adapterVersion := strings.TrimPrefix(codexACPInstallPackage, "@agentclientprotocol/codex-acp@")
	cliVersion := strings.TrimPrefix(codexCLIInstallPackage, "@openai/codex@")
	return fmt.Sprintf(
		`[ "$(codex-acp --version 2>/dev/null)" = "@agentclientprotocol/codex-acp %s" ] && [ "$(codex --version 2>/dev/null)" = "codex-cli %s" ]`,
		adapterVersion,
		cliVersion,
	)
}

// versionCheckCommand compares the complete version token, allowing a CLI's
// human-readable suffix (Amp includes release time). Inputs are trusted pins.
func versionCheckCommand(command, version string) string {
	return fmt.Sprintf(`case "$(%s --version 2>/dev/null)" in "%s"|"%s "*) true ;; *) false ;; esac`, command, version, version)
}

func agentInstalledCheckScript(info agentCommandInfo) string {
	checkScript := "command -v " + info.command + " >/dev/null 2>&1"
	if info.validationCmd != "" {
		checkScript += " && { " + info.validationCmd + "; }"
	}
	return checkScript
}

// agentCommandInfo holds the command, args, env var, and install command for an agent.
// SECURITY: installCmd is passed to sh -c inside the container. It must always be a
// hardcoded literal from getAgentCommandInfo — never derived from external input.
