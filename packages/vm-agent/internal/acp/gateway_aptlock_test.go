package acp

import (
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/aptlock"
)

// The agent install's apt branch deletes the GitHub CLI apt source, and the gh install runs
// in the background at the same time, so the apt branch must take the shared lock first.
func TestAgentInstallAptBranchTakesTheSharedAptLock(t *testing.T) {
	script := agentInstallScript(agentCommandInfo{
		command:    "claude-agent-acp",
		installCmd: "npm install -g " + claudeACPInstallPackage,
		isNpmBased: true,
	})
	lock := strings.Index(script, aptlock.Prelude)
	if lock < 0 {
		t.Fatalf("agentInstallScript does not take the shared apt lock: %q", script)
	}
	removeSource := strings.Index(script, "rm -f /etc/apt/sources.list.d/github-cli.list")
	aptUpdate := strings.Index(script, "apt-get update -qq")
	if removeSource < 0 || aptUpdate < 0 || lock > removeSource || lock > aptUpdate {
		t.Fatalf("the lock (at %d) must precede removing the gh source (%d) and apt-get (%d)", lock, removeSource, aptUpdate)
	}
	release := strings.Index(script, aptlock.Release)
	agentInstall := strings.LastIndex(script, "npm install -g "+claudeACPInstallPackage)
	if release < aptUpdate || release > agentInstall {
		t.Fatalf("the lock must be released (at %d) after apt (%d) and before the agent's npm install (%d)", release, aptUpdate, agentInstall)
	}
}
