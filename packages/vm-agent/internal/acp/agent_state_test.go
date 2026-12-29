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
	fixture := newAgentStatePathFixture(t, containerID, scenario)
	defer fixture.host.Stop()
	fixture.prepareStartupState(t)
	err := fixture.host.startSelectedAgent(context.Background(), "claude-code", &agentCredential{credential: "synthetic-key", credentialKind: "api-key"}, nil, "", false)
	if scenario == "denied-startup" || scenario == "file-at-projects" {
		fixture.assertDeniedStartup(t, err)
		return
	}
	fixture.assertFreshStartup(t, err)
	fixture.preparePromptState(t)
	fixture.assertPromptOutcome(t, runAgentStatePrompt(t, fixture.host))
}

type agentStatePathFixture struct {
	containerID string
	scenario    string
	home        string
	root        string
	host        *SessionHost
	reporter    *recordingErrorReporter
	server      *fakeACPServer
	starts      atomic.Int32
}

func newAgentStatePathFixture(t *testing.T, containerID, scenario string) *agentStatePathFixture {
	t.Helper()
	f := &agentStatePathFixture{containerID: containerID, scenario: scenario, home: t.TempDir()}
	if containerID != "" {
		f.home = "/home/node"
	}
	f.root = filepath.Join(f.home, ".claude")
	if scenario == "override" {
		f.root = filepath.Join(f.home, "custom-state")
	}
	f.reporter = &recordingErrorReporter{}
	f.host = newTestSessionHost(t)
	f.host.config.ErrorReporter = f.reporter
	f.host.config.ContainerWorkDir = f.home
	f.host.config.ContainerUser = "node"
	if containerID != "" {
		f.host.config.ContainerResolver = func() (string, error) { return containerID, nil }
	}
	f.host.config.RuntimeAssetsProvider = func(context.Context) (RuntimeAssets, error) {
		override := ""
		if scenario == "override" {
			override = f.root
		}
		return RuntimeAssets{EnvVars: []RuntimeEnvVar{{Key: "HOME", Value: f.home}, {Key: "CLAUDE_CONFIG_DIR", Value: override}}}, nil
	}
	f.server = newFakeACPServer(true, false)
	f.host.config.StartProcess = func(*agentStartup) (agentProcess, error) {
		f.starts.Add(1)
		process, reader, writer := newFakeAgentProcess(time.Now(), true)
		f.server.serve(reader, writer)
		return process, nil
	}
	return f
}

func (f *agentStatePathFixture) mkdir(path string) error {
	if f.containerID != "" {
		return exec.Command("docker", "exec", "-u", "node", f.containerID, "mkdir", "-p", path).Run()
	}
	return os.MkdirAll(path, 0o700)
}

func (f *agentStatePathFixture) deny(t *testing.T) error {
	target := f.root
	if f.scenario != "denied-startup" {
		target = filepath.Join(f.root, "projects")
	}
	if err := f.mkdir(target); err != nil {
		return err
	}
	if f.containerID != "" {
		return exec.Command("docker", "exec", "-u", "root", f.containerID, "chmod", "0500", target).Run()
	}
	t.Cleanup(func() { _ = os.Chmod(target, 0o700) })
	return os.Chmod(target, 0o500)
}

func (f *agentStatePathFixture) prepareStartupState(t *testing.T) {
	t.Helper()
	switch f.scenario {
	case "denied-startup":
		if err := f.deny(t); err != nil {
			t.Fatal(err)
		}
	case "file-at-projects":
		if err := f.mkdir(f.root); err != nil {
			t.Fatal(err)
		}
		if f.containerID != "" {
			stateDocker(t, f.containerID, "node", "touch", filepath.Join(f.root, "projects"))
		} else if err := os.WriteFile(filepath.Join(f.root, "projects"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func (f *agentStatePathFixture) assertDeniedStartup(t *testing.T, err error) {
	t.Helper()
	if err == nil || f.starts.Load() != 0 {
		t.Fatalf("denied state started an agent: error=%v starts=%d", err, f.starts.Load())
	}
	category := "permission_denied"
	if f.scenario == "file-at-projects" {
		category = "not_directory"
	}
	assertAgentStateFailure(t, err, f.reporter, "startup", category)
	if f.host.StateDirectoryFailure() == nil {
		t.Fatal("startup callback lost state diagnosis")
	}
	// A later selection can fail before process startup (credential lookup).
	// Enter through SelectAgent and prove the prior diagnosis is retired.
	unavailable := newAgentKeyServer(t, 100)
	f.host.config.ControlPlaneURL = unavailable.URL
	f.host.config.HTTPClient = unavailable.Client()
	f.host.SelectAgent(context.Background(), "claude-code")
	if f.host.StateDirectoryFailure() != nil {
		t.Fatal("credential failure reused a previous state diagnosis")
	}
}

func (f *agentStatePathFixture) assertFreshStartup(t *testing.T, err error) {
	t.Helper()
	if err != nil || f.host.Status() != HostReady || f.starts.Load() != 1 {
		t.Fatalf("fresh startup: error=%v status=%v starts=%d", err, f.host.Status(), f.starts.Load())
	}
}

func (f *agentStatePathFixture) preparePromptState(t *testing.T) {
	t.Helper()
	switch f.scenario {
	case "denied-prompt":
		if err := f.deny(t); err != nil {
			t.Fatal(err)
		}
	case "denied-during-prompt":
		f.server.prompt = func() error {
			if err := f.deny(t); err != nil {
				return err
			}
			return errors.New("synthetic raw stderr and private-content-canary")
		}
	}
}

func runAgentStatePrompt(t *testing.T, host *SessionHost) error {
	t.Helper()
	terminalCh := make(chan error, 1)
	host.config.OnPromptComplete = func(_ string, err error) { terminalCh <- err }
	host.HandlePrompt(context.Background(), json.RawMessage(`"state-test"`), json.RawMessage(`{"prompt":[{"type":"text","text":"synthetic request"}]}`), "control-plane", true)
	select {
	case terminal := <-terminalCh:
		return terminal
	case <-time.After(time.Second):
		t.Fatal("prompt completion was not delivered")
		return nil
	}
}

func (f *agentStatePathFixture) assertPromptOutcome(t *testing.T, terminal error) {
	t.Helper()
	wantCalls := int32(1)
	if f.scenario == "denied-prompt" {
		wantCalls = 0
	}
	if f.server.promptCalls.Load() != wantCalls {
		t.Fatalf("Prompt RPC count=%d want %d", f.server.promptCalls.Load(), wantCalls)
	}
	if strings.HasPrefix(f.scenario, "denied-") {
		assertAgentStateFailure(t, terminal, f.reporter, "prompt", "permission_denied")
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
