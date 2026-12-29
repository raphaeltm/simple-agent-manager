package acp

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAgentStateRefusalKeepsPendingPromptNote(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("requires non-root; Docker integration covers root test hosts")
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatal("Node is required for Claude adapter tests")
	}
	exerciseAgentStatePendingNote(t, "")
}

func exerciseAgentStatePendingNote(t *testing.T, containerID string) {
	t.Helper()
	for _, startup := range []bool{false, true} {
		t.Run(map[bool]string{false: "machine-note", true: "startup-instructions"}[startup], func(t *testing.T) {
			exerciseAgentStatePendingNoteKind(t, containerID, startup)
		})
	}
}

func exerciseAgentStatePendingNoteKind(t *testing.T, containerID string, startup bool) {
	t.Helper()
	home := t.TempDir()
	if containerID != "" {
		home = "/home/node"
	}
	root := filepath.Join(home, ".state-note-"+t.Name()[strings.LastIndex(t.Name(), "/")+1:])
	projects := filepath.Join(root, "projects")
	setAgentStateNoteMode(t, containerID, projects, 0o500)
	t.Cleanup(func() { setAgentStateNoteMode(t, containerID, projects, 0o700) })
	host, peer := newPromptRetryTestHost(t, promptRetryScript{responses: []promptRetryResponse{{}, {}}})
	host.stateCheck = &agentStateCheck{
		process: ProcessConfig{ContainerID: containerID, ContainerUser: "node", WorkDir: home,
			EnvVars: []string{"CLAUDE_CONFIG_DIR=" + root}, AcpCommand: "node", AcpArgs: []string{"-e", claudeStateCheckScript}},
		timeout: 5 * time.Second, folder: "Claude/projects",
	}
	host.SetNextPromptNote("pending instructions", startup)
	if err := runAgentStatePrompt(t, host); err == nil {
		t.Fatal("unwritable state was not refused")
	}
	if peer.RequestCount() != 0 || host.nextPromptNote.Load() == nil {
		t.Fatal("state refusal consumed a note without invoking ACP")
	}
	setAgentStateNoteMode(t, containerID, projects, 0o700)
	for range 2 {
		if err := runAgentStatePrompt(t, host); err != nil {
			t.Fatalf("repaired state prompt failed: %v", err)
		}
	}
	prompts := nativeNotePrompts(peer)
	if len(prompts) != 2 || !strings.Contains(prompts[0], "pending instructions") || strings.Contains(prompts[1], "pending instructions") {
		t.Fatal("pending note must reach the first invoked prompt exactly once")
	}
	assertPendingNoteMirrors(t, host, startup)
	if host.stateCheck.check(context.Background(), "prompt") != nil {
		t.Fatal("repaired state did not remain writable")
	}
}

func setAgentStateNoteMode(t *testing.T, containerID, projects string, mode os.FileMode) {
	t.Helper()
	if containerID != "" {
		stateDocker(t, containerID, "node", "mkdir", "-p", projects)
		stateDocker(t, containerID, "root", "chmod", fmt.Sprintf("%04o", mode.Perm()), projects)
		return
	}
	if err := os.MkdirAll(projects, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(projects, mode); err != nil {
		t.Fatal(err)
	}
}
