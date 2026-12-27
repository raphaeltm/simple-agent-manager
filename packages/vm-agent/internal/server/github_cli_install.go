package server

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
)

// ensureGitHubCLIInContainer is the install itself; tests replace it.
var ensureGitHubCLIInContainer = bootstrap.EnsureGitHubCLI

// gitHubCLILifecycleOperation is the lifecycle timing operation that stores each background
// install's duration and outcome (phase gh_cli). It is separate from `workspace`, whose
// summary covers only the steps the agent waits for.
const gitHubCLILifecycleOperation = "github_cli"

// gitHubCLIInstall is one workspace's background GitHub CLI install.
type gitHubCLIInstall struct {
	cancel context.CancelFunc
	done   chan struct{}
}

// startGitHubCLIInstall installs gh in the workspace's devcontainer without delaying setup:
// the caller returns at once and the agent starts while gh installs.
//
// Lifetime (rule 71): the install belongs to the workspace, not to the request or attempt
// that provisioned it (a restore runs under an HTTP request context, provisioning under the
// bootstrap timeout). Its context therefore derives from context.Background(), is cancelled
// by cancelGitHubCLIInstall (stop, delete, eviction) or server shutdown, and bounds the
// attempt with GitHubCLIInstallTimeout. That timeout also bounds the script inside the
// container where the image has a usable `timeout` (EnsureGitHubCLI); a cancel kills only
// the docker exec client. A newer setup of the same workspace cancels the older install and
// waits for its goroutine to end, so two never run at once from this server; the package
// lock (aptlock) keeps apt runs inside the container apart.
func (s *Server) startGitHubCLIInstall(workspaceID string, cfg config.Config) {
	timeout := config.DefaultGitHubCLIInstallTimeout
	if s.config != nil && s.config.GitHubCLIInstallTimeout > 0 {
		timeout = s.config.GitHubCLIInstallTimeout
	}
	ctx, cancel := context.WithCancel(context.Background())
	install := &gitHubCLIInstall{cancel: cancel, done: make(chan struct{})}

	s.gitHubCLIMu.Lock()
	if s.gitHubCLIInstalls == nil {
		s.gitHubCLIInstalls = make(map[string]*gitHubCLIInstall)
	}
	previous := s.gitHubCLIInstalls[workspaceID]
	s.gitHubCLIInstalls[workspaceID] = install
	s.gitHubCLIMu.Unlock()
	if previous != nil {
		previous.cancel()
	}

	go func() {
		defer close(install.done)
		defer cancel()
		defer s.forgetGitHubCLIInstall(workspaceID, install)

		go func() {
			select {
			case <-s.done:
				cancel()
			case <-ctx.Done():
			}
		}()
		// Wait for the previous install even when this one is cancelled first: done must
		// close only after every older install has ended, or a third setup, or a start
		// after a cancel, could run alongside the oldest one. A cancelled install ends
		// quickly, because cancelling kills its docker exec client.
		if previous != nil {
			<-previous.done
		}
		if ctx.Err() != nil {
			return
		}

		attemptCtx, cancelAttempt := context.WithTimeout(ctx, timeout)
		defer cancelAttempt()
		started := time.Now()
		outcome, err := ensureGitHubCLIInContainer(attemptCtx, &cfg)
		duration := time.Since(started)

		if ctx.Err() != nil {
			// Stopped, deleted, evicted or superseded: nobody is waiting for this gh.
			slog.Info("GitHub CLI install cancelled", "workspace", workspaceID, "durationMs", duration.Milliseconds())
			return
		}
		if err != nil {
			slog.Warn("GitHub CLI background install failed (non-fatal)", "workspace", workspaceID, "durationMs", duration.Milliseconds(), "error", err)
			s.appendNodeEvent(workspaceID, "warn", "workspace.gh_cli_failed", "GitHub CLI install failed (non-fatal)", map[string]interface{}{
				"durationMs": duration.Milliseconds(),
				"error":      lifecycleErrorTail(err),
			})
			s.reportGitHubCLIInstall(workspaceID, "error", duration)
			return
		}
		if outcome != bootstrap.GitHubCLIInstalled {
			// Skipped (not a GitHub repository) or already present: nothing was installed,
			// so nothing is recorded and the install-time statistics stay install times.
			slog.Debug("GitHub CLI install not needed", "workspace", workspaceID, "outcome", string(outcome))
			return
		}
		slog.Info("GitHub CLI installed", "workspace", workspaceID, "durationMs", duration.Milliseconds())
		s.reportGitHubCLIInstall(workspaceID, "success", duration)
	}()
}

func (s *Server) forgetGitHubCLIInstall(workspaceID string, install *gitHubCLIInstall) {
	s.gitHubCLIMu.Lock()
	defer s.gitHubCLIMu.Unlock()
	if s.gitHubCLIInstalls[workspaceID] == install {
		delete(s.gitHubCLIInstalls, workspaceID)
	}
}

// cancelGitHubCLIInstall stops the workspace's background install, if one is running.
// Cancelling ends the docker exec client and the record; a package manager already running
// inside the container finishes on its own or ends with the container.
func (s *Server) cancelGitHubCLIInstall(workspaceID string) {
	s.gitHubCLIMu.Lock()
	install := s.gitHubCLIInstalls[workspaceID]
	s.gitHubCLIMu.Unlock()
	if install != nil {
		install.cancel()
	}
}

// reportGitHubCLIInstall stores the install's duration and outcome as one lifecycle timing
// (operation github_cli, phase gh_cli). Best effort and bounded, like every timing summary.
// The token is read now: it may have been renewed while gh installed.
func (s *Server) reportGitHubCLIInstall(workspaceID, outcome string, duration time.Duration) {
	token := s.callbackTokenForWorkspace(workspaceID)
	if s.config == nil || s.config.ControlPlaneURL == "" || token == "" || workspaceID == "" {
		return
	}
	payload := map[string]interface{}{
		"operation": gitHubCLILifecycleOperation,
		"outcome":   outcome,
		"phases":    []lifecycleTiming{{Phase: "gh_cli", DurationMs: duration.Milliseconds()}},
	}
	ctx, cancel := context.WithTimeout(context.Background(), s.sessionSnapshotProgressReportTimeout())
	defer cancel()
	var response map[string]interface{}
	if err := s.doSnapshotJSON(ctx, http.MethodPost, workspaceID, "/lifecycle-timings", token, payload, &response); err != nil {
		// Do not log response bodies: telemetry cannot become an error-data channel.
		slog.Debug("GitHub CLI install timing delivery failed", "workspace", workspaceID)
	}
}

// isProvisionedCallbackError reports whether setup finished and only the control-plane callback
// failed (bootstrap.CallbackError). Such a workspace runs, so it gets gh like any other.
func isProvisionedCallbackError(err error) bool {
	var cbErr *bootstrap.CallbackError
	return errors.As(err, &cbErr)
}
