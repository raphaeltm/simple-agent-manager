package acp

import (
	"context"
	"os/exec"
)

// InstallShared installs a coding agent for every workspace of a machine, with the versions this
// release pins. The caller's environment decides where: npm follows NPM_CONFIG_PREFIX. Workspaces
// that find the agent on PATH skip their own install. Only npm agents can be shared this way.
func InstallShared(ctx context.Context, agentType string) (installed bool, err error) {
	info := getAgentCommandInfo(agentType, "")
	if !info.isNpmBased {
		return false, nil
	}
	return true, installAgentBinaryLocal(ctx, info)
}

// AgentInstalled reports whether the pinned version of an agent answers on the current PATH.
func AgentInstalled(ctx context.Context, agentType string) bool {
	info := getAgentCommandInfo(agentType, "")
	return exec.CommandContext(ctx, localShellPath, "-c", agentInstalledCheckScript(info)).Run() == nil
}
