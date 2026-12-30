//go:build integration

package acp

import (
	"os/exec"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/container"
)

func TestIntegration_AgentStateStartupAndPrompt(t *testing.T) {
	for _, scenario := range []string{"fresh", "denied-startup", "file-at-projects", "denied-prompt", "denied-during-prompt", "override"} {
		t.Run(scenario, func(t *testing.T) {
			exerciseAgentStatePath(t, newAgentStateContainer(t), scenario)
		})
	}
}

func TestIntegration_AgentStateRefusalKeepsPendingPromptNote(t *testing.T) {
	exerciseAgentStatePendingNote(t, newAgentStateContainer(t))
}

func newAgentStateContainer(t *testing.T) string {
	t.Helper()
	out, err := exec.Command(container.DockerCLIPath(), "run", "-d", config.DefaultDevcontainerImage, "sleep", "infinity").Output()
	if err != nil {
		t.Fatal(err)
	}
	id := strings.TrimSpace(string(out))
	t.Cleanup(func() { _ = exec.Command(container.DockerCLIPath(), "rm", "-f", id).Run() })
	return id
}
