package acp

import (
	"context"
	"fmt"
	"os/exec"
	"runtime"

	"github.com/workspace/vm-agent/internal/config"
)

// SharedCodexRuntimeRoot is where SAM's Codex runtime lives. Its reviewed scripts name this path.
const SharedCodexRuntimeRoot = codexC2ReleaseRoot

// codexRuntimeRunsHere reports whether SAM's Codex runtime has a build for this system.
func codexRuntimeRunsHere() bool { return runtime.GOOS == "linux" && runtime.GOARCH == "amd64" }

// InstallShared installs a coding agent for every workspace of a machine, with the versions this
// release pins. The caller's environment decides where: npm follows NPM_CONFIG_PREFIX. Workspaces
// that find the agent there skip their own install.
func InstallShared(ctx context.Context, agentType, controlPlaneURL string) error {
	if agentType == "openai-codex" && codexRuntimeRunsHere() {
		return installSharedCodexRuntime(ctx, controlPlaneURL)
	}
	info := getAgentCommandInfo(agentType, "")
	if !info.isNpmBased {
		return fmt.Errorf("%s cannot be shared", agentType)
	}
	return installAgentBinaryLocal(ctx, info)
}

func installSharedCodexRuntime(ctx context.Context, controlPlaneURL string) error {
	verify := func() error {
		return exec.CommandContext(ctx, localShellPath, "-c", codexC2CandidateCheck).Run()
	}
	if verify() == nil {
		return nil
	}
	script, err := codexRuntimeInstallScript(controlPlaneURL, config.DefaultCodexRuntimeInstallTimeout, config.DefaultCodexRuntimeInstallKillGrace)
	if err != nil {
		return err
	}
	if out, err := exec.CommandContext(ctx, localShellPath, "-c", script).CombinedOutput(); err != nil {
		return fmt.Errorf("install the Codex runtime: %w: %s", err, tail(string(out), 300))
	}
	return verify()
}

func tail(text string, limit int) string {
	if len(text) > limit {
		return text[len(text)-limit:]
	}
	return text
}
