//go:build integration

package acp

import (
	"os/exec"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

func TestIntegration_AgentStateStartupAndPrompt(t *testing.T) {
	for _, scenario := range []string{"fresh", "denied-startup", "file-at-projects", "denied-prompt", "denied-during-prompt", "override"} {
		t.Run(scenario, func(t *testing.T) {
			out, err := exec.Command("docker", "run", "-d", config.DefaultDevcontainerImage, "sleep", "infinity").Output()
			if err != nil {
				t.Fatal(err)
			}
			id := strings.TrimSpace(string(out))
			t.Cleanup(func() { _ = exec.Command("docker", "rm", "-f", id).Run() })
			exerciseAgentStatePath(t, id, scenario)
		})
	}
}
