package bootstrap

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

func TestHostGitUsesOrdinaryCredentialsAndOnlyBuiltEnvironment(t *testing.T) {
	fakeDevcontainerUser(t, &devcontainerUser{name: "docker-user", uid: 1001, gid: 1002, groups: []uint32{1002, 1003}, home: "/home/docker-user"}, nil)
	t.Setenv("CALLBACK_TOKEN", "node-secret-canary")
	t.Setenv("BOOTSTRAP_TOKEN", "bootstrap-canary")
	t.Setenv("SAM_AGENT_ONLY_PROBE", "private-canary")
	t.Setenv("GIT_CONFIG_COUNT", "2")
	t.Setenv("GIT_DIR", "/agent/private")
	cmd, err := authenticatedGitCommand(context.Background(), rootlessCLIConfig("docker-user"), "https://example.invalid/repo.git", "https://user:synthetic-token@example.invalid/repo.git", "status")
	if err != nil {
		t.Fatal(err)
	}
	attr := cmd.SysProcAttr
	if attr == nil || !attr.Setpgid || attr.Credential == nil || attr.Credential.Uid != 1001 || attr.Credential.Gid != 1002 || len(attr.Credential.Groups) != 2 || cmd.Cancel == nil {
		t.Fatalf("identity and cancellation must coexist: %+v", attr)
	}
	if cmd.Dir != "/" {
		t.Fatal("Git retained the agent's working directory")
	}
	env := strings.Join(cmd.Env, "\n")
	for _, forbidden := range []string{"canary", "GIT_DIR="} {
		if strings.Contains(env, forbidden) {
			t.Fatalf("agent state reached host Git: %s", forbidden)
		}
	}
	if strings.Contains(strings.Join(cmd.Args, " "), "synthetic-token") || !strings.Contains(env, "GIT_CONFIG_COUNT=2") || !strings.Contains(env, "GIT_CONFIG_KEY_0=credential.helper\nGIT_CONFIG_VALUE_0=\n") || !strings.Contains(env, "HOME=/home/docker-user") {
		t.Fatal("clone authentication must be command-scoped environment, with the ordinary home")
	}
}

func TestHostGitWithoutInjectedTokenPreservesRegularCredentialHelpers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "gitconfig")
	if err := os.WriteFile(path, []byte("[credential]\n helper = ordinary-helper-canary\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", path)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	url := "https://example.invalid/repo.git"
	cmd, err := authenticatedGitCommand(t.Context(), &config.Config{}, url, url, "config", "--get-all", "credential.helper")
	if err != nil {
		t.Fatal(err)
	}
	output, err := cmd.CombinedOutput()
	if err != nil || strings.TrimSpace(string(output)) != "ordinary-helper-canary" {
		t.Fatalf("no-token regular clone lost its user authentication helper: %v", err)
	}
}

func TestHostGitFailsClosedWhenDockerAccountCannotBeResolved(t *testing.T) {
	fakeDevcontainerUser(t, nil, errors.New("unknown account"))
	cmd, err := hostGitCommand(t.Context(), rootlessCLIConfig("missing"), "status")
	if err == nil || cmd != nil {
		t.Fatal("unresolved rootless identity returned a privileged command")
	}
	cmd, err = hostGitCommand(t.Context(), &config.Config{}, "status")
	if err != nil || cmd.SysProcAttr.Credential != nil {
		t.Fatal("regular Docker identity must remain unchanged")
	}
}
