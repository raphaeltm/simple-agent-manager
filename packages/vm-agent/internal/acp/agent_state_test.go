package acp

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestAgentStateStartupAndPrompt(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("permission controls need non-root; Docker integration covers root test hosts")
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Fatal("Node is required for Claude adapter tests")
	}
	for _, scenario := range []string{"fresh", "denied-startup", "file-at-projects", "denied-prompt", "denied-during-prompt", "override"} {
		t.Run(scenario, func(t *testing.T) { exerciseAgentStatePath(t, "", scenario) })
	}
}

// The same production SessionHost startup/HandlePrompt path is exercised by
// Docker integration with a real non-root filesystem, not a mocked probe result.
func exerciseAgentStatePath(t *testing.T, containerID, scenario string) {
	t.Helper()
	home := t.TempDir()
	if containerID != "" {
		home = "/home/node"
	}
	root := filepath.Join(home, ".claude")
	if scenario == "override" {
		root = filepath.Join(home, "custom-state")
	}
	mkdir := func() {
		t.Helper()
		if containerID != "" {
			stateDocker(t, containerID, "node", "mkdir", "-p", root)
			return
		}
		if err := os.MkdirAll(root, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	deny := func() error {
		target := root
		if scenario != "denied-startup" {
			target = filepath.Join(root, "projects")
		}
		if containerID != "" {
			if err := exec.Command("docker", "exec", "-u", "node", containerID, "mkdir", "-p", target).Run(); err != nil {
				return err
			}
			return exec.Command("docker", "exec", "-u", "root", containerID, "chmod", "0500", target).Run()
		}
		if err := os.MkdirAll(target, 0o700); err != nil {
			return err
		}
		t.Cleanup(func() { _ = os.Chmod(target, 0o700) })
		return os.Chmod(target, 0o500)
	}
	if scenario == "denied-startup" {
		if err := deny(); err != nil {
			t.Fatal(err)
		}
	}
	if scenario == "file-at-projects" {
		mkdir()
		if containerID != "" {
			stateDocker(t, containerID, "node", "touch", filepath.Join(root, "projects"))
		} else if err := os.WriteFile(filepath.Join(root, "projects"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	reporter := &recordingErrorReporter{}
	host := newTestSessionHost(t)
	defer host.Stop()
	host.config.ErrorReporter = reporter
	host.config.ContainerWorkDir = home
	host.config.ContainerUser = "node"
	if containerID != "" {
		host.config.ContainerResolver = func() (string, error) { return containerID, nil }
	}
	host.config.RuntimeAssetsProvider = func(context.Context) (RuntimeAssets, error) {
		override := ""
		if scenario == "override" {
			override = root
		}
		return RuntimeAssets{EnvVars: []RuntimeEnvVar{{Key: "HOME", Value: home}, {Key: "CLAUDE_CONFIG_DIR", Value: override}}}, nil
	}
	server := newFakeACPServer(true, false)
	var starts atomic.Int32
	host.config.StartProcess = func(*agentStartup) (agentProcess, error) {
		starts.Add(1)
		process, reader, writer := newFakeAgentProcess(time.Now(), true)
		server.serve(reader, writer)
		return process, nil
	}
	err := host.startSelectedAgent(context.Background(), "claude-code", &agentCredential{credential: "synthetic-key", credentialKind: "api-key"}, nil, "", false)
	if scenario == "denied-startup" || scenario == "file-at-projects" {
		if err == nil || starts.Load() != 0 {
			t.Fatalf("denied state started an agent: error=%v starts=%d", err, starts.Load())
		}
		category := "permission_denied"
		if scenario == "file-at-projects" {
			category = "not_directory"
		}
		assertAgentStateFailure(t, err, reporter, "startup", category)
		if host.StateDirectoryFailure() == nil {
			t.Fatal("startup callback lost state diagnosis")
		}
		// A later selection can fail before process startup (credential lookup).
		// Enter through SelectAgent and prove the prior diagnosis is retired.
		unavailable := newAgentKeyServer(t, 100)
		host.config.ControlPlaneURL = unavailable.URL
		host.config.HTTPClient = unavailable.Client()
		host.SelectAgent(context.Background(), "claude-code")
		if host.StateDirectoryFailure() != nil {
			t.Fatal("credential failure reused a previous state diagnosis")
		}
		return
	}
	if err != nil || host.Status() != HostReady || starts.Load() != 1 {
		t.Fatalf("fresh startup: error=%v status=%v starts=%d", err, host.Status(), starts.Load())
	}
	if scenario == "denied-prompt" {
		if err := deny(); err != nil {
			t.Fatal(err)
		}
	}
	if scenario == "denied-during-prompt" {
		server.prompt = func() error {
			if err := deny(); err != nil {
				return err
			}
			return errors.New("synthetic raw stderr and private-content-canary")
		}
	}
	terminalCh := make(chan error, 1)
	host.config.OnPromptComplete = func(_ string, err error) { terminalCh <- err }
	host.HandlePrompt(context.Background(), json.RawMessage(`"state-test"`), json.RawMessage(`{"prompt":[{"type":"text","text":"synthetic request"}]}`), "control-plane", true)
	var terminal error
	select {
	case terminal = <-terminalCh:
	case <-time.After(time.Second):
		t.Fatal("prompt completion was not delivered")
	}
	wantCalls := int32(1)
	if scenario == "denied-prompt" {
		wantCalls = 0
	}
	if server.promptCalls.Load() != wantCalls {
		t.Fatalf("Prompt RPC count=%d want %d", server.promptCalls.Load(), wantCalls)
	}
	if strings.HasPrefix(scenario, "denied-") {
		assertAgentStateFailure(t, terminal, reporter, "prompt", "permission_denied")
	} else if terminal != nil {
		t.Fatalf("normal prompt failed: %v", terminal)
	}
}

func assertAgentStateFailure(t *testing.T, err error, reporter *recordingErrorReporter, phase, category string) {
	t.Helper()
	var stateErr *agentStateError
	if !errors.As(err, &stateErr) {
		t.Fatalf("error=%v, want structured agent state failure", err)
	}
	if stateErr.phase != phase || stateErr.category != category || !strings.Contains(stateErr.folder, "/projects") {
		t.Fatalf("wrong bounded state failure: %v", err)
	}
	if got := ClassifyPromptError(err); got != stateErr.Error() {
		t.Fatalf("task callback classification=%q", got)
	}
	found := false
	for _, report := range reporter.reports {
		if report.message == "ACP Prompt failed" {
			t.Fatal("state failure fell through to generic prompt diagnostic")
		}
		if report.context["error"] == agentStateUnwritable && report.context["phase"] == phase {
			found = true
		}
		encoded, _ := json.Marshal(report.context)
		if strings.Contains(string(encoded), "private-content-canary") {
			t.Fatal("raw error leaked")
		}
	}
	if !found {
		t.Fatal("no structured phase/folder/category report")
	}
}

func stateDocker(t *testing.T, id, user string, args ...string) {
	t.Helper()
	command := append([]string{"exec", "-u", user, id}, args...)
	if err := exec.Command("docker", command...).Run(); err != nil {
		t.Fatalf("synthetic state fixture operation failed: %v", err)
	}
}

func TestAgentStateUnknownIsNotDenied(t *testing.T) {
	check := &agentStateCheck{process: ProcessConfig{ContainerID: "missing", DockerExecutable: "/no-such-docker"}, timeout: time.Second}
	if got := check.result(context.Background()); got != "unknown" {
		t.Fatalf("result=%q", got)
	}
	if err := check.check(context.Background(), "startup"); err != nil {
		t.Fatalf("unknown refused: %v", err)
	}
}
