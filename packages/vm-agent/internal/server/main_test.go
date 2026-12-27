package server

import (
	"context"
	"os"
	"testing"

	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
)

// TestMain keeps the background GitHub CLI install (github_cli_install.go) from running
// docker for tests that provision a workspace for another reason. Its own tests replace the
// install with a held fake (holdGitHubCLIInstall).
func TestMain(m *testing.M) {
	ensureGitHubCLIInContainer = func(context.Context, *config.Config) (bootstrap.GitHubCLIOutcome, error) {
		return bootstrap.GitHubCLISkipped, nil
	}
	os.Exit(m.Run())
}
