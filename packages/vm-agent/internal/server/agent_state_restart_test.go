package server

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/config"
)

// Reaches resumeFromMemory's real SelectAgent/runtime-assets/Node probe path,
// without supplying a preclassified error or replacing the restart helper.
func TestAgentStateFailureSurvivesRestartFreshStart(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("permission controls run non-root")
	}
	for _, last := range []bool{false, true} {
		t.Run(map[bool]string{false: "no-conversation", true: "last-fresh-attempt"}[last], func(t *testing.T) {
			exerciseAgentStateRestartFreshStart(t, last)
		})
	}
}

func exerciseAgentStateRestartFreshStart(t *testing.T, last bool) {
	t.Helper()
	home, tc := prepareStateCallbackScenario(t, "startup")
	tc.previousACP = last
	f := newInstantStartupFixture(t, tc)
	f.server.config.Role = config.RoleWorkspace
	f.server.config.PersistenceDBPath = filepath.Join(t.TempDir(), "state.db")
	f.server.config.ResumeSessionsOnStart = false
	f.server.acpConfig.ProcessLauncher = instantRejectedACPLauncher{acceptAuth: true}
	f.prepareSession(t, tc)
	f.server.rememberSession("workspace-1", "agent-1", "claude-code", acp.AcpInteractionRuntimeConfig{})
	m, err := f.server.readRememberedSession(rememberedSessionName("agent-1"))
	if err != nil {
		t.Fatal(err)
	}
	cutOffNoted := false
	_, err = f.server.resumeFromMemory(m, last, &cutOffNoted)
	want := "agent_state_unwritable: phase=startup folder=${CLAUDE_CONFIG_DIR:-~/.claude}/projects category=permission_denied"
	if err == nil || err.Error() != want || restartErrorText(err) != want {
		t.Fatalf("restart lost the bounded state diagnosis: %v", err)
	}
	if strings.Contains(err.Error(), home) {
		t.Fatal("restart diagnosis leaked the effective home")
	}
	if err := os.Chmod(filepath.Join(home, ".claude", "projects"), 0o700); err != nil {
		t.Fatal(err)
	}
	host, err := f.server.resumeFromMemory(m, last, &cutOffNoted)
	if err != nil || host == nil || host.Status() != acp.HostReady || host.StateDirectoryFailure() != nil {
		t.Fatalf("restart did not recover after the state folder was repaired: %v", err)
	}
}
