package server

import (
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
)

const standaloneGitBinaryPath = "/usr/bin/git"

// standaloneGitCredentialHelperScript is a git credential helper for standalone
// (cf-container) mode. Unlike the devcontainer helper, the agent runs in the
// SAME container as the vm-agent.
//
// GitHub and GitLab both exchange through the local vm-agent /git-credential
// endpoint on every operation, so a long session never depends on a token that has
// expired since it started. GitLab additionally requires a
// path-bound request before the endpoint will release a broad user OAuth token.
// The endpoint performs the workspace/provider/path authorization checks before
// returning credentials.
const standaloneGitCredentialHelperScriptTemplate = `#!/bin/sh
[ "${1:-get}" = "get" ] || exit 0
host=""
path=""
protocol=""
while IFS= read -r line; do
  [ -z "$line" ] && break
  case "$line" in
    host=*) host="${line#host=}" ;;
    path=*) path="${line#path=}" ;;
    protocol=*) protocol="${line#protocol=}" ;;
  esac
done
[ -n "$host" ] || exit 0
[ -n "${SAM_WORKSPACE_ID:-}" ] || exit 0
case "$host" in
  github.com|api.github.com)
    ;;
  *)
    [ -n "$path" ] || exit 0
    ;;
esac

url_encode_query_value() {
  printf '%s' "$1" | sed 's/%/%25/g; s/&/%26/g; s/=/%3D/g; s/?/%3F/g; s/#/%23/g; s/+/%2B/g; s/ /%20/g'
}

# Where this chat's agent answers, written in when the helper was installed. Never a port read from
# the environment: on a Mac another chat could be listening on it.
# SAM_GIT_CREDENTIAL_ENDPOINT points a helper without a socket elsewhere (tests); a socket always wins.
endpoint={{ agent_endpoint }}
socket={{ agent_socket }}
if [ -z "$socket" ] && [ -n "${SAM_GIT_CREDENTIAL_ENDPOINT:-}" ]; then
  endpoint="$SAM_GIT_CREDENTIAL_ENDPOINT"
fi

workspace_id=$(url_encode_query_value "$SAM_WORKSPACE_ID")
encoded_host=$(url_encode_query_value "$host")
encoded_protocol=$(url_encode_query_value "$protocol")
credential_query="workspaceId=${workspace_id}&host=${encoded_host}&protocol=${encoded_protocol}"
if [ -n "$path" ]; then
  encoded_path=$(url_encode_query_value "$path")
  credential_query="${credential_query}&path=${encoded_path}"
fi

exchange_token={{ git_credential_exchange_token }}
# Through a pipe, not as an argument: on a Mac every user can read the arguments of every program.
if [ -n "$socket" ]; then
  printf 'header = "Authorization: Bearer %s"\n' "$exchange_token" |
    curl --unix-socket "$socket" -K - -fsS --max-time {{ credential_timeout_seconds }} "${endpoint}?${credential_query}" 2>/dev/null || true
else
  printf 'header = "Authorization: Bearer %s"\n' "$exchange_token" |
    curl -K - -fsS --max-time {{ credential_timeout_seconds }} "${endpoint}?${credential_query}" 2>/dev/null || true
fi
`

// agentEndpoint is where the helper reaches this agent. It is written into the helper when the
// agent installs it, so the helper never guesses: a Mac chat's agent listens on a unix socket in the
// chat's own folder (config.Socket), everything else on its loopback port.
type agentEndpoint struct {
	socket string
	port   int
}

func agentEndpointOf(cfg *config.Config) agentEndpoint {
	if cfg == nil {
		return agentEndpoint{}
	}
	return agentEndpoint{socket: cfg.Socket, port: cfg.Port}
}

// url is what curl asks for. Over a socket the host name only fills the request line.
func (e agentEndpoint) url() string {
	switch {
	case e.socket != "":
		return "http://localhost/git-credential"
	case e.port > 0:
		return "http://127.0.0.1:" + strconv.Itoa(e.port) + "/git-credential"
	}
	return ""
}

func renderStandaloneGitCredentialHelperScript(timeout time.Duration, exchangeToken string, at agentEndpoint) (string, error) {
	if timeout <= 0 {
		return "", fmt.Errorf("invalid git credential timeout: %s", timeout)
	}
	exchangeToken = strings.TrimSpace(exchangeToken)
	if exchangeToken == "" {
		return "", fmt.Errorf("git credential exchange token is required")
	}
	timeoutSeconds := strconv.FormatFloat(timeout.Seconds(), 'f', -1, 64)
	script := strings.ReplaceAll(
		standaloneGitCredentialHelperScriptTemplate,
		"{{ credential_timeout_seconds }}",
		timeoutSeconds,
	)
	if at.url() == "" {
		return "", fmt.Errorf("the agent's socket or port is required")
	}
	script = strings.ReplaceAll(script, "{{ agent_endpoint }}", shellSingleQuote(at.url()))
	script = strings.ReplaceAll(script, "{{ agent_socket }}", shellSingleQuote(at.socket))
	return strings.ReplaceAll(script, "{{ git_credential_exchange_token }}", shellSingleQuote(exchangeToken)), nil
}

// ConfigureStandaloneGitCredentialHelper installs a git credential helper that
// delegates credentials to the local vm-agent exchange. This lets the agent's
// `git` commands (clone, ls-remote, fetch, push) authenticate in standalone mode
// for the whole session, not just the first token lifetime. `gh` gets its token
// from exec_with_secrets.
// Failures are non-fatal — the agent can still run without git access.
//
// The helper's exchange bearer is keyed to the container's single workspace
// (cfg.WorkspaceID); the standalone server serves no other workspace
// (newPTYManagerForWorkspace and isKnownWorkspaceGitCredentialRequest refuse
// other IDs). An in-container agent restart reuses the existing helper's bearer
// while it validates, so a git command in flight keeps authenticating.
//
// The helper is rewritten on every start, so a chat made by an older agent gets the current endpoint
// as soon as its agent restarts on the new build.
func ConfigureStandaloneGitCredentialHelper(cfg *config.Config) {
	helperPath, workspaceID := cfg.GitCredentialHelperPath, cfg.WorkspaceID
	if err := installStandaloneGitCredentialExchange(helperPath, workspaceID, cfg.GitCredentialTimeout, agentEndpointOf(cfg)); err != nil {
		// Fail closed and visibly: without an installed bearer the local
		// exchange refuses every request, so git auth is unavailable.
		slog.Error("standalone git: credential exchange not installed; agent git auth unavailable",
			"workspaceID", workspaceID, "error", err, "action", "git_auth_disabled")
		return
	}

	useStandaloneGitCredentialHelper(helperPath)
}

// useStandaloneGitCredentialHelper points Git at the helper. It prefers system config so the helper
// applies regardless of HOME/user, and falls back to global if the system gitconfig is not writable.
// That one is in the home folder, which a restored backup replaces, so a restore calls this again.
func useStandaloneGitCredentialHelper(helperPath string) {
	if out, err := exec.Command(standaloneGitBinaryPath, "config", "--system", "credential.helper", helperPath).CombinedOutput(); err != nil {
		slog.Warn("standalone git: system credential.helper config failed, trying global",
			"error", err, "output", strings.TrimSpace(string(out)))
		if out2, err2 := exec.Command(standaloneGitBinaryPath, "config", "--global", "--replace-all", "credential.helper", helperPath).CombinedOutput(); err2 != nil {
			slog.Warn("standalone git: global credential.helper config failed; agent git auth unavailable",
				"error", err2, "output", strings.TrimSpace(string(out2)))
			return
		}
	}
	if out, err := exec.Command(standaloneGitBinaryPath, "config", "--system", "credential.useHttpPath", "true").CombinedOutput(); err != nil {
		slog.Warn("standalone git: system credential.useHttpPath config failed, trying global",
			"error", err, "output", strings.TrimSpace(string(out)))
		if out2, err2 := exec.Command(standaloneGitBinaryPath, "config", "--global", "--replace-all", "credential.useHttpPath", "true").CombinedOutput(); err2 != nil {
			slog.Warn("standalone git: global credential.useHttpPath config failed; GitLab git auth may be unavailable",
				"error", err2, "output", strings.TrimSpace(string(out2)))
		}
	}

	slog.Info("standalone git: credential helper configured", "path", helperPath)
}

// installStandaloneGitCredentialExchange writes the helper at path with the
// workspace's exchange bearer, reusing the bearer of an existing helper while it
// still validates, and installs the bearer's digest for a new one.
func installStandaloneGitCredentialExchange(path, workspaceID string, timeout time.Duration, at agentEndpoint) error {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return fmt.Errorf("workspace id is required for the git credential exchange")
	}
	exchangeToken, reused, err := bootstrap.ResolveGitCredentialExchangeToken(workspaceID, path)
	if err != nil {
		return removeOlderHelper(path, fmt.Errorf("prepare credential exchange: %w", err))
	}
	if err := writeStandaloneGitCredentialHelper(path, timeout, exchangeToken, at); err != nil {
		return removeOlderHelper(path, fmt.Errorf("write credential helper: %w", err))
	}
	if reused {
		return nil
	}
	if err := bootstrap.InstallGitCredentialExchange(workspaceID, exchangeToken); err != nil {
		_ = os.Remove(path)
		return fmt.Errorf("install credential exchange: %w", err)
	}
	return nil
}

// removeOlderHelper deletes the helper at path after an install failed. A helper an older agent wrote
// may still name a port; with no new one written, none is safer.
func removeOlderHelper(path string, cause error) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.Join(cause, fmt.Errorf("remove older helper: %w", err))
	}
	return cause
}

func writeStandaloneGitCredentialHelper(path string, timeout time.Duration, exchangeToken string, at agentEndpoint) error {
	script, err := renderStandaloneGitCredentialHelperScript(timeout, exchangeToken, at)
	if err != nil {
		return fmt.Errorf("render helper: %w", err)
	}
	if err := writeOwnerOnlyExecutable(path, script); err != nil {
		return fmt.Errorf("write helper: %w", err)
	}
	return nil
}

// writeOwnerOnlyExecutable writes an executable script readable only by its
// owner. os.WriteFile only applies the mode when creating the file, and a
// restored Cloudflare Container snapshot can already contain the file with
// broader permissions, so the mode is re-applied explicitly. The vm-agent and
// the agent run as the same node user, so owner-only access is sufficient and
// avoids exposing the credential exchange.
//
// A git or gh process may be executing the file while it is rewritten (an
// in-container agent restart), so an unchanged script is left alone and a
// changed one is replaced by rename. If the directory does not let this user
// create a sibling temp file, the file is rewritten in place as before.
func writeOwnerOnlyExecutable(path, script string) error {
	if current, err := os.ReadFile(path); err == nil && string(current) == script {
		return os.Chmod(path, 0o700)
	}
	if err := replaceOwnerOnlyExecutable(path, script); err == nil {
		return nil
	}
	if err := os.WriteFile(path, []byte(script), 0o700); err != nil {
		return err
	}
	return os.Chmod(path, 0o700)
}

func replaceOwnerOnlyExecutable(path, script string) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+"-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if _, err := tmp.WriteString(script); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpPath, 0o700); err != nil {
		return err
	}
	return os.Rename(tmpPath, path)
}

func shellSingleQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}
