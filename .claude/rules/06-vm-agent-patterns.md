---
paths:
  - 'packages/cloud-init/**'
  - 'packages/vm-agent/**'
  - 'scripts/vm/**'
---

# VM Agent Technical Patterns

## VM Agent Lifecycle Pattern

When the VM agent needs to make critical HTTP calls to the control plane (e.g., `/request-shutdown`):

1. **Make the call BEFORE local shutdown** — `srv.Stop()` tears down the HTTP server, agent sessions and reporters. Network calls after this may fail.
2. **Always use retry logic with backoff** — A single HTTP call is never reliable enough. Use 3 attempts with 5-second delays.
3. **Log response bodies on failure** — Status codes alone are insufficient. Always read and log `resp.Body` on non-2xx responses.
4. **Never rely solely on the VM to clean itself up** — The control plane MUST have a fallback mechanism.

### Systemd Restart Gotchas

- `Restart=always` restarts the service whenever it exits, regardless of `systemctl disable` or `systemctl mask`
- `systemctl disable` only prevents boot-time auto-start, NOT runtime restarts
- `systemctl mask` requires `daemon-reload` to take effect on a running service
- **Solution**: Block forever with `select {}` after requesting shutdown. The VM will be deleted externally.
- A stop ends only when every process in the unit's cgroup is gone, not when the agent is. The
  devcontainer CLI leaves an attached `docker run --sig-proxy=false` client there, and that client
  ignores SIGTERM: until 2026-12-28 a stop or crash waited the full 90 s for it. The unit sets
  `KillMode=mixed` (`packages/cloud-init/src/template.ts`). Measure a changed unit on a real VM, from
  the journal's stop and start lines, with a workspace whose container the running agent started: an
  idle VM, and an agent that was restarted already, have no such client
- What the agent started is killed with it and cannot clean up. Work that a later start would take
  for finished needs a mark on disk until it is (`unfinishedCloneFile` in
  `packages/vm-agent/internal/bootstrap/workspace_dir_reset.go`)

## Defense-in-Depth for Async Operations

When a remote system (VM) is responsible for triggering its own cleanup:

1. **Primary path**: VM calls `/request-shutdown` directly after detecting idle timeout
2. **Fallback path**: Control plane heartbeat handler checks idle deadline and initiates deletion server-side
3. **Both paths must use the same deletion logic** — reuse `deleteServer()`, `deleteDNSRecord()`, `cleanupWorkspaceDNSRecords()`
4. **Guard against duplicate execution** — Use DB status transitions (`running` -> `stopping`) as a lock.

## High-Frequency Callback Signals

When the VM agent converts high-frequency runtime or harness lifecycle signals
into HTTP callbacks to the control plane, do not post one callback per edge.

Required pattern:

1. **Coalesce before crossing the network** — debounce bursts and send the latest
   resolved state after a short quiet window.
2. **Serialize callback sends per signal source** — one source must not have
   multiple in-flight POSTs that can arrive out of order and overwrite each
   other.
3. **Read authoritative local state at send time** — edge handlers may record
   intent, but they must not capture a status value that can become stale before
   the POST lands.
4. **Dedupe only after success** — failed POST attempts must not update the
   "last successfully reported" state; periodic re-report loops remain the
   reliability backstop.
5. **Test cadence and ordering** — regression tests must prove bursts collapse,
   turn-boundary stale reports are suppressed, and semantically new payloads
   such as runtime-work lease changes still reach the control plane.

## Modifying Cloud-Init

1. Edit `packages/cloud-init/src/template.ts`
2. Update variable types in `src/variables.ts`, validation in `src/validate.ts` and wiring in `src/generate.ts` when needed
3. Ingress-mode blocks (Origin CA direct mode, Cloudflare Tunnel mode) live in `src/template-ingress.ts`, and the self-host reverse-tunnel (frpc) blocks in `src/template-reverse-tunnel.ts`; each renders only for its mode. Keep user-data under the 32 KB Hetzner limit, and keep `tests/cloudflare-output-snapshot.test.ts` passing unchanged when editing shared fragments
4. Test cloud-init generation through the workspace provisioning flow

### Runcmd Interpreter Contract

Cloud-init executes scalar `runcmd` entries through `/bin/sh`. On SAM's Ubuntu
VM images, that is Dash rather than Bash.

1. Keep scalar `runcmd` entries POSIX-compatible. Use `set -eu`; do not use
   `pipefail`, process substitution, here-strings, Bash arrays, or other
   Bash-only syntax.
2. If a command genuinely requires Bash, invoke `/bin/bash` explicitly or write
   a file with a `#!/bin/bash` shebang and call that file from `runcmd`.
3. Tests for a changed command block must parse the rendered YAML, extract the
   actual `runcmd` entry, and execute it under its declared interpreter with
   harmless stubs for external side effects. String-presence assertions alone do
   not prove the runtime shell contract.

## System Git Config in Devcontainers

When VM-agent bootstrap code needs to write system Git config inside a devcontainer, use the shared `configureSystemGit()` helper (`packages/vm-agent/internal/bootstrap/bootstrap.go:2126`) instead of invoking `git config --system` directly. Both `ensureGitCredentialHelper()` (credential helper setup) and `ensureGitIdentity()` (user.email / user.name) already route through this helper.

Direct `git config --system` calls can fail provisioning when `/etc/gitconfig.lock` is left behind by a concurrent or interrupted config write (`isGitConfigLockError()` at `bootstrap.go:2205` detects this). The shared helper retries with backoff, checks for an active `git config` process before treating the lock as stale, and removes the lock only when safe. See the retained incident lesson in this rule.

## Progress Watchdogs Must Observe Their Longest Step

Any idle/progress watchdog in this package must be fed by a signal the work it guards
actually emits. The apply watchdog was fed only by persisted `ApplyProgressEvent`s, which
`docker compose up` emits once at start and then never — so slow image pulls were SIGKILLed
as hung applies. `runCompose` now treats compose stderr as the liveness signal
(`internal/deploy/compose.go`, `livenessWriter`), mirroring `newIdleProgressReader` in
`internal/deploy/artifact_client.go`.

Full rule, including the tail-retention and cancel-cause traps:
`.claude/rules/53-scheduled-handler-isolation-and-liveness-signals.md` §5c.

## Never Replace a Resource Whose Identity Was Recorded

Physical deletion proves ownership of a workspace root by its device and inode, recorded
when SAM creates the root (`createOwnedWorkspaceRoot`). Any later step that deletes and
recreates that path gives it a new inode, and deletion then refuses it forever with 409
"host workspace root ownership is unproven". Bootstrap did this before every fresh clone
until 2026-11-01. Empty the directory in place instead (`clearWorkspaceDirForClone`), and
test the real provisioning path through to an accepted deletion
(`internal/server/workspace_deletion_clone_identity_test.go`). Hold the original directory
open in such a test, or inode reuse can make a replaced root pass.

## Model Catalog and Harness Compatibility

When adding models, verify the minimum supported harness **and the SDK bundled
inside its ACP adapter**, not just the separately installed CLI. Update the shared
agent install manifest, Go installer, Instant image and sandbox companion pins
in the same change. Run `pnpm quality:agent-install-manifest`, execute installed
version checks against stale adapter/current CLI pairs, and verify a real model
prompt before shipping. A successful ACP initialization alone does not prove that
the provider accepts the bundled SDK version. Claude Code is the exception to the
bundled-SDK check: SAM points its adapter at the verified companion CLI
(`CLAUDE_CODE_EXECUTABLE`, `getAgentExtraEnvVars`), so the companion pin is the
version that must support the model.

## Durable Deletion Records

Treat pre-lock queue reads as identifiers only; reload the intent under the workspace lifecycle lock before acting. Never save an old intent merely because an attempt failed. Metadata absence is not deletion proof: recovery must verify directory, containers and volume absence while retaining identity and preservation guards. Exercise the inline/background interleaving with barriers in regression tests.

## Steering Must Preserve Human-Stop Semantics

An advertised steering extension and safe idle fallback do not prove safe live delivery.
Exercise queued tools through the shipped adapter and inspect model requests plus native
transcripts for synthetic human-stop instructions; pair every steer regression with a
real cancel control. Queue notices for adapters that cannot preserve this distinction.
