package server

import (
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

// The scripts earlier vm-agents put in front of gh. Containers created by them
// keep running, so jobs must still give gh their own token through these.
const (
	earlierGhWrapper = `#!/bin/sh
_token=$(printf 'protocol=https\nhost=github.com\n\n' | git credential fill 2>/dev/null | sed -n 's/^password=//p')
if [ -n "$_token" ]; then
  export GH_TOKEN="$_token"
fi
exec '{{ real_gh }}' "$@"
`
	earlierGhShim = `#!/bin/sh
if [ "${SAM_GITHUB_TOKEN_INJECTED:-}" = 1 ] && [ -n "${GH_TOKEN:-}" ]; then
  exec '{{ real_gh }}' "$@"
fi
sam_gh_token=$(printf 'protocol=https\nhost=github.com\n\n' | '{{ credential_helper }}' get 2>/dev/null | sed -n 's/^password=//p' | head -n 1)
if [ -n "$sam_gh_token" ]; then
  GH_TOKEN=$sam_gh_token
  export GH_TOKEN
else
  echo 'gh: SAM could not refresh GitHub credentials; refusing to run gh' >&2
  exit 1
fi
unset sam_gh_token
exec '{{ real_gh }}' "$@"
`
)

func TestRemoveStandaloneGhShimLeavesOtherPrograms(t *testing.T) {
	t.Parallel()
	for name, tc := range map[string]struct {
		content string
		kept    bool
	}{
		"earlier shim":   {earlierGhShim, false},
		"gh of the user": {"#!/bin/sh\necho gh of the user\n", true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			path := filepath.Join(t.TempDir(), "gh")
			if err := os.WriteFile(path, []byte(tc.content), 0o700); err != nil {
				t.Fatal(err)
			}
			removeStandaloneGhShim(path)
			removeStandaloneGhShim(path) // the next vm-agent start finds nothing to do
			if _, err := os.Stat(path); (err == nil) != tc.kept {
				t.Fatalf("file kept = %t, want %t", err == nil, tc.kept)
			}
		})
	}
}

func TestMcpCredentialStatusPointsGitHubProjectsAtExec(t *testing.T) {
	for repository, want := range map[string]string{
		"https://github.com/octo/repo.git": gitHubTokenHint,
		"https://gitlab.com/octo/repo.git": "GitHub personal access token",
	} {
		t.Run(repository, func(t *testing.T) {
			t.Setenv("GH_TOKEN", "")
			s := mcpTestServer(t, "https://api.example.com")
			s.config.Role = "standalone"
			s.config.WorkspaceID = "ws-001"
			s.config.Repository = repository
			s.workspaces["ws-001"] = &WorkspaceRuntime{ID: "ws-001", Status: "running", Repository: repository, WorkspaceDir: t.TempDir()}
			rec := mcpGET(t, s, "/workspaces/ws-001/mcp/credential-status", "ws-001", true, s.handleMcpCredentialStatus)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d: %s", rec.Code, rec.Body)
			}
			var status McpCredentialStatusResponse
			decodeJSON(t, rec, &status)
			if len(status.Credentials) == 0 || status.Credentials[0].Name != "GH_TOKEN" || status.Credentials[0].Hint != want {
				t.Fatalf("credentials = %+v, want GH_TOKEN with hint %q", status.Credentials, want)
			}
		})
	}
}
