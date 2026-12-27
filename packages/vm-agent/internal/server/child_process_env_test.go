package server

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/secretexec"
)

// The VM agent's own environment carries its control-plane credential. These
// tests put a credential in the process environment, as an unscrubbed agent
// would have it, and drive each standalone (Instant / own machine) site that
// starts a process: the child must not see it, and must still get an ordinary
// variable, so a child that never ran cannot pass.

const childEnvCredential = "fake-node-credential-for-child-env-tests"

func setChildEnvFixture(t *testing.T) {
	t.Helper()
	t.Setenv("CALLBACK_TOKEN", childEnvCredential)
	t.Setenv("BOOTSTRAP_TOKEN", childEnvCredential)
	t.Setenv("SAM_CHILD_ENV_LIVENESS", "present")
}

func assertChildEnv(t *testing.T, env string) {
	t.Helper()
	if !strings.Contains(env, "SAM_CHILD_ENV_LIVENESS=present") {
		t.Fatalf("child did not run with the agent's ordinary environment; got %d bytes", len(env))
	}
	if strings.Contains(env, childEnvCredential) || strings.Contains(env, "CALLBACK_TOKEN=") {
		t.Fatal("child process inherited the agent's control-plane credential")
	}
}

func TestStandaloneWorkspaceExecDoesNotPassTheNodeCredential(t *testing.T) {
	setChildEnvFixture(t)
	s := &Server{config: &config.Config{Role: config.RoleStandalone, WorkspaceID: "ws-1"}}
	cmd, err := s.workspaceExecCommandWithEnv(context.Background(), "", "", t.TempDir(), []string{"SAM_EXTRA=1"}, "printenv")
	if err != nil {
		t.Fatal(err)
	}
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("printenv: %v", err)
	}
	assertChildEnv(t, string(out))
	if !strings.Contains(string(out), "SAM_EXTRA=1") || !strings.Contains(string(out), "SAM_WORKSPACE_ID=ws-1") {
		t.Fatal("workspace exec lost the caller's or the workspace's variables")
	}
}

// Session commands (secret exec) build their environment through the same
// helper, from a caller-supplied base when one is set. Neither base may carry
// the credential through.
func TestStandaloneSessionExecEnvironmentDropsTheNodeCredential(t *testing.T) {
	setChildEnvFixture(t)
	for name, inherited := range map[string][]string{
		"explicit base": {"CALLBACK_TOKEN=" + childEnvCredential, "BOOTSTRAP_TOKEN=" + childEnvCredential, "SAM_CHILD_ENV_LIVENESS=present"},
		"process base":  os.Environ(),
	} {
		t.Run(name, func(t *testing.T) {
			env := standaloneWorkspaceExecEnv("ws-1", inherited, []string{"CALLBACK_TOKEN_FROM_CALLER=kept"})
			assertChildEnv(t, strings.Join(env, "\n"))
			if !strings.Contains(strings.Join(env, "\n"), "CALLBACK_TOKEN_FROM_CALLER=kept") {
				t.Fatal("caller-supplied entries must be kept")
			}
		})
	}
}

// A git alias that starts with "!" runs a shell command: one of the ways a
// repository's own configuration runs code under the agent's git.
func gitEnvDumpArgs(dump string) []string {
	return []string{"-c", "alias.samdump=!env > '" + dump + "'", "samdump"}
}

func TestStandaloneGitCommandDoesNotPassTheNodeCredential(t *testing.T) {
	setChildEnvFixture(t)
	dir := t.TempDir()
	dump := filepath.Join(dir, "env")
	// No extra environment: before, this left cmd.Env nil and inherited everything.
	if _, err := runStandaloneGitCommand(context.Background(), dir, nil, gitEnvDumpArgs(dump)...); err != nil {
		t.Fatalf("git: %v", err)
	}
	data, err := os.ReadFile(dump)
	if err != nil {
		t.Fatal(err)
	}
	assertChildEnv(t, string(data))
}

// Instant takes the standalone branch (through workspace exec); the unscoped helper serves local
// callers. Both start git.
func TestStandaloneSnapshotGitDoesNotPassTheNodeCredential(t *testing.T) {
	setChildEnvFixture(t)
	for name, server := range map[string]*Server{
		"unscoped":   {config: &config.Config{}},
		"standalone": {config: &config.Config{Role: config.RoleStandalone, WorkspaceID: "ws-1"}},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			dump := filepath.Join(dir, "env")
			run := server.standaloneSnapshotGitWithInput(dir)
			if _, err := run(context.Background(), nil, nil, gitEnvDumpArgs(dump)...); err != nil {
				t.Fatalf("git: %v", err)
			}
			data, err := os.ReadFile(dump)
			if err != nil {
				t.Fatal(err)
			}
			assertChildEnv(t, string(data))
		})
	}
}

// The remote probe runs the repository's configured upload-pack program.
func TestSnapshotRemoteProbeDoesNotPassTheNodeCredential(t *testing.T) {
	setChildEnvFixture(t)
	dump := filepath.Join(t.TempDir(), "env")
	uploadPack := filepath.Join(t.TempDir(), "upload-pack")
	script := "#!/bin/sh\nenv > '" + dump + "'\nexec git-upload-pack \"$@\"\n"
	if err := os.WriteFile(uploadPack, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	repo, _ := initSnapshotRemoteRepo(t)
	runGit(t, repo, "config", "remote.origin.uploadpack", uploadPack)
	for name, cfg := range map[string]*config.Config{
		"unscoped":   {SessionSnapshotProgressReportTimeout: time.Second},
		"standalone": {Role: config.RoleStandalone, WorkspaceID: "ws-1", SessionSnapshotProgressReportTimeout: time.Second},
	} {
		t.Run(name, func(t *testing.T) {
			_ = os.Remove(dump)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if _, err := snapshotRemoteAdvertisement(ctx, repo, &Server{config: cfg}, nil); err != nil {
				t.Fatalf("probe: %v", err)
			}
			data, err := os.ReadFile(dump)
			if err != nil {
				t.Fatal(err)
			}
			assertChildEnv(t, string(data))
		})
	}
}

// exec_with_secrets on an Instant host runs the command directly, with no base
// environment configured: the process environment is what it starts from.
func TestStandaloneSessionExecDoesNotPassTheNodeCredential(t *testing.T) {
	setChildEnvFixture(t)
	s := &Server{config: &config.Config{Role: config.RoleStandalone, WorkspaceID: "ws-1"}}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	result := s.execInSession(ctx, "ws-1", sessionExecTarget{Cwd: t.TempDir()}, secretexec.Input{
		Argv:        []string{"env"},
		OutputLimit: 256 << 10,
	})
	if result.ExitCode != 0 {
		t.Fatalf("session exec exit %d", result.ExitCode)
	}
	assertChildEnv(t, result.Stdout)
	if !strings.Contains(result.Stdout, "SAM_WORKSPACE_ID=ws-1") {
		t.Fatal("session exec lost the workspace variables")
	}
}
