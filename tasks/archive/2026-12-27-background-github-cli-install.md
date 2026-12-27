# Install the GitHub CLI in the background during VM workspace setup

SAM task `01MAV2N41ZZCXGG988ZYT4E25K`, idea `01MANWR095B9N30AHTHCMB40RW`.

## Problem

`ensureGitHubCLI` (`packages/vm-agent/internal/bootstrap/bootstrap.go`) installs `gh` into the
workspace container synchronously in both `bootstrap.Run` and `PrepareWorkspace`. Lightweight
workspaces use a stock image without `gh`, so each lightweight start and wake pays about 6 s
(production median, `lifecycle_phase_timings`, operation `workspace`, phase `gh_cli`) before the
agent can start. Only the agent uses `gh`. Raphaël does not want `gh` baked into images.

## Research findings

- Callers of the install, all of which reach it through `PrepareWorkspace` or `bootstrap.Run`:
  - `provisionWorkspaceRuntimeWithLifecycleLockHeld` (`internal/server/workspace_provisioning.go`):
    fresh create, restart, rebuild (`startWorkspaceProvision`, background context) and snapshot
    restore/wake (`restoreSessionSnapshot`, HTTP request context, under the lifecycle lock).
  - `recoverWorkspaceRuntimeLocked` (same file): container recovery from agent/terminal WebSocket
    requests (request context).
  - `BootstrapWorkspace` (`internal/server/workspace_bootstrap.go`) -> `bootstrap.Run`: legacy boot.
- Standalone agent (Instant containers, user-owned machines): `reprovisionStandaloneWorkspace` never
  called the install. Instant images bake `gh` (`apps/api/Dockerfile.vm-agent-container`,
  `Dockerfile.sandbox`). Unchanged.
- The install uses apt (or apk). The agent's own install (`agentInstallScript`,
  `internal/acp/gateway.go`) also runs `apt-get` and deletes the github-cli apt list when the
  container's Node is older than 22, as root via `docker exec`. Running both at once can fail
  either side on the dpkg/lists lock, or delete the list mid-install.
- No setup step configures `gh` after the install: the agent reads `GH_TOKEN` (an
  exec_with_secrets placeholder, `internal/acp/runtime_assets.go`) when it runs `gh`.
- Lifecycle timings: `gh_cli` is recorded through the boot-log phase observer into the `workspace`
  summary. A background install needs its own record: operation `github_cli`.
- Stop/delete/evict/shutdown paths: `handleStopWorkspace` and `stopSessionHostsForWorkspaceWith`
  (delete, eviction, shutdown).

## Checklist

- [x] Move the install to `bootstrap/github_cli.go` as `EnsureGitHubCLI` returning an outcome
- [x] Remove the synchronous calls from `Run` and `PrepareWorkspace`
- [x] Server-owned background install per workspace with its own lifetime context, cancelled on
      stop, delete, eviction and shutdown; a new install waits for the previous one; attempt timeout
      configurable (`GH_CLI_INSTALL_TIMEOUT`, default 5m)
- [x] Start it after setup succeeds on every VM path (provision, recovery, legacy bootstrap)
- [x] Serialize apt inside the container: shared flock prelude in the gh install and the agent's
      apt branch; `DPkg::Lock::Timeout` in the injected apt config
- [x] Record duration and outcome: lifecycle-timings callback, operation `github_cli`, phase
      `gh_cli`; node event on failure
- [x] API + shared accept and store operation `github_cli`
- [x] Tests through the real provisioning path (barrier, failure, stop cancels, already present,
      caller context cancelled); guards proven discriminating
- [x] Docs updated
- [ ] Staging: before/after dispatch-to-agent-start, gh-missing window, stored outcome row

## Acceptance criteria

- Setup reports ready while the install is still running.
- The install finishes afterwards and `gh` works with the agent's credentials.
- A failed install leaves the workspace healthy and is stored as `github_cli` / `error`.
- Stopping the workspace mid-install cancels it.
- A container that already has `gh` does no install.
