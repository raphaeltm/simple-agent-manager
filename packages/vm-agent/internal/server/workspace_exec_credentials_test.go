package server

import (
	"bytes"
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/workspace/vm-agent/internal/config"
)

func TestStandaloneRuntimeGitCommandUsesTrustedWorkspaceCredentialExchange(t *testing.T) {
	exchange := newStandaloneCredentialExchange(t, "owned-workspace", http.StatusOK, "fresh-runtime-token")
	t.Setenv("SAM_WORKSPACE_ID", "other-workspace")
	t.Setenv("GH_TOKEN", "stale-runtime-token")
	t.Setenv("GITHUB_TOKEN", "stale-other-token")
	s := &Server{config: &config.Config{Role: config.RoleStandalone, WorkspaceID: exchange.workspaceID}}
	cmd, err := s.workspaceExecCommandWithEnv(context.Background(), "", "", t.TempDir(),
		[]string{"SAM_WORKSPACE_ID=extra-other-workspace", "GH_TOKEN=extra-stale-token"},
		"git", "-c", "credential.helper=", "-c", "credential.helper="+exchange.helperPath,
		"-c", "credential.useHttpPath=true", "credential", "fill")
	if err != nil {
		t.Fatal(err)
	}
	// Keep git's surrounding test environment hermetic while preserving the
	// production command builder's scoped environment and arguments.
	cmd.Env = withoutTestGitOverrides(cmd.Env)
	cmd.Env = append(cmd.Env, "SAM_GIT_CREDENTIAL_ENDPOINT="+exchange.endpoint, "GIT_TERMINAL_PROMPT=0")
	cmd.Stdin = strings.NewReader("protocol=https\nhost=github.com\npath=owner/repo.git\n\n")
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("runtime git credential exchange failed: %v", err)
	}
	if !bytes.Contains(out, []byte("password=fresh-runtime-token")) {
		t.Fatal("runtime git did not receive the fresh credential")
	}
	if got := exchange.lastRequestQuery().Get("workspaceId"); got != exchange.workspaceID {
		t.Fatalf("credential exchange used wrong workspace: %q", got)
	}
	assertRuntimeCommandHasNoToken(t, cmd.Args, cmd.Env)
}

func TestStandaloneRuntimeGitRefusesMissingLaunchIdentity(t *testing.T) {
	exchange := newStandaloneCredentialExchange(t, "owned-workspace", http.StatusOK, "fresh-runtime-token")
	s := &Server{config: &config.Config{Role: config.RoleStandalone}}
	cmd, err := s.workspaceExecCommandWithEnv(context.Background(), "", "", t.TempDir(),
		[]string{"SAM_WORKSPACE_ID=" + exchange.workspaceID}, "git", "-c", "credential.helper=",
		"-c", "credential.helper="+exchange.helperPath, "credential", "fill")
	if err != nil {
		t.Fatal(err)
	}
	cmd.Env = withoutTestGitOverrides(cmd.Env)
	cmd.Env = append(cmd.Env, "SAM_GIT_CREDENTIAL_ENDPOINT="+exchange.endpoint, "GIT_TERMINAL_PROMPT=0")
	cmd.Stdin = strings.NewReader("protocol=https\nhost=github.com\n\n")
	if _, err := cmd.Output(); err == nil {
		t.Fatal("git acquired credentials without launch identity")
	}
	if exchange.mintCalls.Load() != 0 {
		t.Fatal("git minted credentials using untrusted workspace identity")
	}
}

func withoutTestGitOverrides(env []string) []string {
	result := make([]string, 0, len(env))
	for _, entry := range env {
		if !strings.HasPrefix(entry, "GIT_") && !strings.HasPrefix(entry, "SAM_GIT_CREDENTIAL_ENDPOINT=") {
			result = append(result, entry)
		}
	}
	return result
}

func assertRuntimeCommandHasNoToken(t *testing.T, args, env []string) {
	t.Helper()
	for _, entries := range [][]string{args, env} {
		for _, entry := range entries {
			if strings.Contains(entry, "runtime-token") || strings.Contains(entry, "stale-token") || strings.Contains(entry, "stale-other-token") {
				t.Fatal("runtime command retained a credential")
			}
		}
	}
}
