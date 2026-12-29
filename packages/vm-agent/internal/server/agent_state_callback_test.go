package server

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
)

// Reaches the actual start endpoint, runtime-assets HTTP boundary, SessionHost,
// ACP peer (for mid-prompt denial) and task-status callback. No preclassified
// error or host status is supplied by the test.
func TestAgentStateFailureReachesTaskCallback(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("permission controls run non-root")
	}
	for _, scenario := range []string{"startup", "fresh-startup", "during-prompt"} {
		t.Run(scenario, func(t *testing.T) {
			home, tc := prepareStateCallbackScenario(t, scenario)
			f := newInstantStartupFixture(t, tc)
			f.server.acpConfig.ProcessLauncher = instantRejectedACPLauncher{acceptAuth: true}
			f.prepareSession(t, tc)
			startStateCallbackSession(t, f, tc)
			body := receiveStateFailureCallback(t, f)
			assertStateFailureCallback(t, body, scenario, home)
		})
	}
}

func prepareStateCallbackScenario(t *testing.T, scenario string) (string, instantStartupScenario) {
	t.Helper()
	home := t.TempDir()
	projects := filepath.Join(home, ".claude", "projects")
	if err := os.MkdirAll(projects, 0o700); err != nil {
		t.Fatal(err)
	}
	tc := instantStartupScenario{mode: config.TaskModeTask, freshWorkspace: scenario == "fresh-startup", runtimeEnv: []map[string]any{
		{"key": "HOME", "value": home}, {"key": "CLAUDE_CONFIG_DIR", "value": filepath.Dir(projects)},
	}}
	if scenario == "during-prompt" {
		tc.runtimeEnv = append(tc.runtimeEnv, map[string]any{"key": "SAM_TEST_STATE_DENY_ON_PROMPT", "value": projects})
	} else if err := os.Chmod(projects, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(projects, 0o700) })
	return home, tc
}

func startStateCallbackSession(t *testing.T, f *instantStartupFixture, tc instantStartupScenario) {
	t.Helper()
	response := nodeManagementPOST(t, f.server, f.server.handleStartAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{
		"agentType": "claude-code", "initialPrompt": "synthetic request", "projectId": "project-1", "taskId": "task-1", "taskMode": tc.mode, "settingsResolved": true, "freshWorkspace": tc.freshWorkspace,
	})
	if response.Code != http.StatusAccepted {
		t.Fatalf("start response=%d", response.Code)
	}
}

func receiveStateFailureCallback(t *testing.T, f *instantStartupFixture) map[string]any {
	t.Helper()
	select {
	case body := <-f.received:
		return body
	case <-time.After(15 * time.Second):
		t.Fatal("state failure never reached task callback")
		return nil
	}
}

func assertStateFailureCallback(t *testing.T, body map[string]any, scenario, home string) {
	t.Helper()
	if body["toStatus"] != "failed" {
		t.Fatalf("callback did not report failure: %#v", body)
	}
	phase := "startup"
	if scenario == "during-prompt" {
		phase = "prompt"
	}
	diagnosis := "agent_state_unwritable: phase=" + phase + " folder=${CLAUDE_CONFIG_DIR:-~/.claude}/projects category=permission_denied"
	if scenario == "fresh-startup" {
		// Keep the existing fresh-start preservation contract; the reason carries
		// the bounded diagnosis alongside that stable lifecycle code.
		if body["errorMessage"] != agentStartupFailedStopReason || body["reason"] != "Agent failed to start: "+diagnosis {
			t.Fatalf("startup callback lost state diagnosis: %#v", body)
		}
	} else if body["errorMessage"] != diagnosis {
		t.Fatalf("task callback lost state diagnosis: %#v", body)
	}
	encoded, _ := json.Marshal(body)
	if strings.Contains(string(encoded), home) || strings.Contains(string(encoded), "private-content-canary") {
		t.Fatal("task callback leaked environment or raw ACP error")
	}
}
