---
title: VM Agent Reference
description: The Go agent running on each VM — managing containers and AI coding agent sessions.
---

The VM Agent is a Go binary (`packages/vm-agent/`) that runs on each provisioned node. On a [machine someone added](/docs/architecture/security/#machines-people-add-themselves) the same binary is also the background service (`vm-agent machine run`), and one more copy runs inside each workspace. On a rented node it listens on port 8443 (HTTPS) and provides HTTP/WebSocket endpoints for container management and AI coding agent sessions (Claude Code, OpenAI Codex, Gemini CLI, Google Antigravity, Mistral Vibe, OpenCode, and Amp).

## HTTP Endpoints

### Health

```
GET /health
```

Unauthenticated liveness check. Returns only `{ "status": "healthy" }` — no workspace IDs or other sensitive data are exposed. Richer diagnostics are available via the authenticated `/system-info`, `/metrics/export`, and `/debug-package` endpoints.

### Agent Sessions

```
WebSocket /agent/ws
```

Opens an AI coding agent session using the Agent Communication Protocol (ACP). The full session lifecycle is also exposed through control-plane-authenticated HTTP endpoints:

```
GET    /workspaces/{workspaceId}/agent-sessions
POST   /workspaces/{workspaceId}/agent-sessions
POST   /workspaces/{workspaceId}/agent-sessions/{sessionId}/start
POST   /workspaces/{workspaceId}/agent-sessions/{sessionId}/prompt
GET    /workspaces/{workspaceId}/agent-sessions/{sessionId}/prompt-receipts/{deliveryId}
POST   /workspaces/{workspaceId}/agent-sessions/{sessionId}/checkpoint-rollovers
GET    /workspaces/{workspaceId}/agent-sessions/{sessionId}/checkpoint-rollovers/{operationId}
GET    /workspaces/{workspaceId}/agent-capabilities
POST   /workspaces/{workspaceId}/agent-sessions/{sessionId}/cancel
POST   /workspaces/{workspaceId}/agent-sessions/{sessionId}/stop
POST   /workspaces/{workspaceId}/agent-sessions/{sessionId}/suspend
POST   /workspaces/{workspaceId}/agent-sessions/{sessionId}/resume
POST   /workspaces/{workspaceId}/agent-sessions/{sessionId}/hibernate
POST   /workspaces/{workspaceId}/agent-sessions/{sessionId}/restore
```

#### Durable prompt delivery protocol

Protocol version 1 adds an optional exact-once delivery envelope to both the session `start` request (for its `initialPrompt`) and the existing `prompt` endpoint. Existing callers may omit `deliveryId` and preserve the legacy behavior. A versioned follow-up caller sends:

```json
{
  "protocolVersion": 1,
  "deliveryId": "stable-control-plane-delivery-id",
  "messageId": "chat-message-id",
  "prompt": "Prompt text"
}
```

For `start`, place the same `protocolVersion`, `deliveryId`, and optional `messageId` alongside the existing `agentType` and `initialPrompt` fields. The VM persists the receipt before invocation. Repeating the same delivery ID and identical request never invokes the agent twice. After a lost HTTP response, read the receipt endpoint before deciding what to do. An `in_flight` receipt discovered after the VM Agent runtime has restarted becomes `ambiguous`; it is deliberately never replayed because the prior agent invocation may have occurred. Receipts store a request hash and lifecycle metadata, not prompt text.

Capabilities are VM-authoritative. Version 1 uses the following nested shape; callers must retain the returned `runtimeIdentity` when reconciling a lost response:

```json
{
  "protocolVersion": 1,
  "runtimeIdentity": "vm-runtime-id",
  "promptReceipts": {
    "supported": true,
    "lookup": true,
    "states": ["accepted", "in_flight", "completed", "ambiguous"]
  },
  "checkpointRollover": {
    "supported": true,
    "automatic": false,
    "states": ["accepted", "in_progress", "completed", "superseded", "failed"],
    "defaultGraceMs": 30000,
    "maxGraceMs": 120000,
    "operationTimeoutMs": 120000
  }
}
```

A newly accepted versioned prompt returns HTTP 202; an identical duplicate returns HTTP 200. Both use the same response envelope:

```json
{
  "status": "accepted",
  "sessionId": "acp-session-id",
  "receipt": {
    "deliveryId": "stable-control-plane-delivery-id",
    "state": "in_flight",
    "runtimeIdentity": "vm-runtime-id",
    "acceptedAt": 1786312800123,
    "completedAt": null
  }
}
```

`acceptedAt` and `completedAt` are Unix epoch milliseconds. HTTP 409 with envelope status `not_ready` proves non-acceptance for the current attempt; HTTP 409 with status `conflict` means the delivery ID belongs to different prompt intent. Receipt lookup returns HTTP 404 with a `not_found` receipt carrying the current VM runtime identity. Automatic replay is allowed only for that positive same-runtime `not_found` result. A changed runtime identity, an unstructured 404, or an unavailable capability/receipt probe is terminally ambiguous and must not be replayed.

#### Checkpoint rollover protocol

Checkpoint rollover is opt-in and inert until the control plane calls it. Discover support and configured bounds from `GET /workspaces/{workspaceId}/agent-capabilities`, then submit:

```json
{
  "protocolVersion": 1,
  "operationId": "stable-rollover-operation-id",
  "graceMs": 30000
}
```

The operation moves through `accepted`, `in_progress`, then `completed`, `superseded`, or `failed`. The VM sends ACP `session/cancel` and `session/close`, waits the bounded grace, force-stops the harness if necessary, restarts it, and requires `LoadSession` of the exact previous ACP session ID. Failure to load that session is explicit; the VM never creates a fresh session as fallback. Natural completion and explicit user cancellation supersede checkpoint preemption. Repeat the same operation ID to reconcile a lost response; a different request with the same ID returns `operation_id_conflict`.

Activity reports use one immutable `promptStartedAt` epoch for the accepted prompt. Periodic re-reports reuse it, and only a newly accepted prompt gets a new epoch. Hard deadlines report terminal `error`, not `idle`, so an errored host cannot appear available with stale work.

### Tab Management

```
GET /workspaces/{workspaceId}/tabs
```

Returns the list of open tabs (shell and agent sessions) for a workspace. Used to restore tabs on page refresh.

### Container Management

```
GET    /workspaces
POST   /workspaces
POST   /workspaces/{workspaceId}/stop
POST   /workspaces/{workspaceId}/restart
POST   /workspaces/{workspaceId}/rebuild
DELETE /workspaces/{workspaceId}
GET    /workspaces/{workspaceId}/events
```

Create, list, and manage workspace containers. Called by the API Worker during workspace provisioning and lifecycle operations.

### Git

```
GET /workspaces/{workspaceId}/git/status
GET /workspaces/{workspaceId}/git/diff
GET /workspaces/{workspaceId}/git/file
GET /workspaces/{workspaceId}/git/branches
```

Read git state for the workspace repository. Used by the project chat "Changes" view.

### Files & Worktrees

```
GET    /workspaces/{workspaceId}/files/list
GET    /workspaces/{workspaceId}/files/find
GET    /workspaces/{workspaceId}/files/raw
GET    /workspaces/{workspaceId}/files/download
POST   /workspaces/{workspaceId}/files/upload
GET    /workspaces/{workspaceId}/worktrees
POST   /workspaces/{workspaceId}/worktrees
DELETE /workspaces/{workspaceId}/worktrees
```

Browse, stream, upload, and download files inside the workspace container, and manage git worktrees.

### Ports

```
GET /workspaces/{workspaceId}/ports
    /workspaces/{workspaceId}/ports/{port}/{path...}
    /workspaces/{workspaceId}/local-forward/{port}/{path...}
```

List detected listening ports and proxy HTTP traffic to a service running inside the container (powers exposed-port preview URLs).

### Diagnostics & Observability

```
GET /debug-package
GET /system-info
GET /events
GET /events/export
GET /metrics/export
GET /logs
GET /logs/stream
GET /containers
```

The `/debug-package` endpoint bundles cloud-init logs, journald, Docker logs, system info, events/metrics databases, provisioning timings, and network config into a single downloadable archive — the fastest way to diagnose a node without SSH.

Node-wide diagnostics require a node-scoped management token issued by the control plane. Workspace browser sessions and workspace-scoped management tokens are not accepted for these routes because a single node can host multiple workspaces. User-facing node observability should go through the control-plane `/api/nodes/{nodeId}/...` proxy routes, which verify node ownership and sign the node-scoped token for the VM Agent.

## Subsystems

### Container Manager

Handles Docker operations:

- `devcontainer up` — build and start devcontainer from repo config
- `docker exec` — execute commands inside containers
- Git credential injection — injects GitHub tokens for push access
- Named volume management — persistent storage across container restarts

### Resource monitoring and eviction

The agent samples Linux memory pressure (PSI) and bounded Docker statistics, and watches Docker OOM events. Heartbeats include per-container memory use, memory limit, CPU use, and process count. These measurements describe observed consumption; admission still uses the configured workspace reservations and effective host reserve.

ResourceGuard chooses a running workspace under critical pressure and rechecks ownership and pressure before stopping its container. An OOM event must match the workspace's current container and container start time. Warning pressure is observable without triggering an eviction. Sustained critical pressure can trigger another attempt after the configured cooldown, using fresh metrics.

Before stopping a running container, the agent requires a bounded session snapshot. A snapshot failure leaves that container running and does not mark or report an eviction. Docker reports an OOM exit after the victim has already stopped, so that path creates a short-lived isolated helper from the exact stopped container and its volumes, captures the snapshot without running the original entrypoint, and removes the helper image and container. If that capture fails, the eviction remains fail-closed instead of silently resuming from stale state. A successful stop or already-stopped OOM capture transitions the workspace to `evicted`; the control plane closes its compute-usage interval and active sessions. Failed stops do not report a completed eviction.

The pre-stop capture comes from a live container, so it cannot prove the agent's last files were saved. After `docker stop`, and before the eviction is recorded, the agent therefore takes a final capture of the stopped container through the same helper (`captureQuiescedEvictionSnapshot` in `internal/server/eviction_final_snapshot.go`). The completion reports `quiesced` only when the source never ran again during the capture and no other container, running or exited since the capture began, mounts the workspace volume, the host clone or a directory above it (`requireNoForeignWorkspaceWriters`), checked before the capture and again just before completion. A container started with `--rm` and removed again inside the window leaves no record and is not detected; no SAM component starts one against a workspace's storage. A degraded final capture is reported as failed rather than completed, so it never replaces the pre-stop capture's artifacts. An OOM victim captured through the helper is already final. The control plane treats only a quiesced capture as preserved, which is what lets it delete the evicted source after the conversation resumes elsewhere. A final capture that fails or times out (`EVICTION_FINAL_SNAPSHOT_TIMEOUT_SECONDS`) keeps the pre-stop capture: the conversation still relocates, the source files stay on the node, and the node's normal retirement deadline bounds them. From the stop's write-ahead intent until the eviction is recorded, the workspace is marked as finalizing in memory (`markEvictionFinalizing`): the heartbeat's callback retry leaves that intent to the controller instead of reconciling it as an interrupted stop, and ordinary snapshot requests are refused (`requireWorkspaceNotEvicting`, HTTP 409 for synchronous and background sleep requests, checked under the workspace lifecycle lock before the request touches the runtime) so no later capture can replace the final one. After an agent restart nothing is in flight, so the reconciler owns the intent as before; the intent records that the pre-stop capture succeeded.

Helpers are bounded. Each helper is removed when its capture ends; if that removal fails or the agent crashes, the startup reaper, the periodic stale-helper reaper or workspace deletion removes it later. The capture waits for that removal only within its own deadline. One headroom check and its `docker commit` run at a time per node, because concurrent commits share the Docker root. Each helper container and committed image carries a `sam.snapshot-helper.workspace` label, a memory and process limit (`SNAPSHOT_HELPER_MEMORY_LIMIT`, `SNAPSHOT_HELPER_PIDS_LIMIT`), and is created only when the Docker root keeps `SNAPSHOT_HELPER_MIN_FREE_BYTES` free beyond the source's writable layer. The agent removes leftover helpers at startup before eviction can start, and workspace deletion removes that workspace's helpers before removing its volume, because a helper's `--volumes-from` reference would otherwise make the volume removal fail on every retry. The helper runs with no network, no capabilities and no-new-privileges; it inherits the source's mounts, and the devcontainer is an environment boundary, not a security boundary.

PSI thresholds must be finite percentages greater than zero and at most 100, with warning no higher than critical.

The agent persists the eviction fence before stopping, then retries a token-free callback record across transient failures and agent restarts. Retry eligibility is bounded below by the complete operation lease (60 seconds with default settings), even if the configured backoff cap is smaller; the heartbeat cadence determines when an eligible row is attempted. Ordinary browser reconnects, automatic recovery, legacy bootstrap, and replayed create requests cannot clear that fence. An admitted restart rotates the generation and clears it. Older local metadata without a proven project identity is ineligible for automatic eviction until an authenticated workspace/session metadata update supplies that identity; monitoring and existing host cgroup limits remain active.

The eviction, not the agent supervisor, owns the agent's exit. `docker stop` kills the agent's `docker exec` process roughly 100ms before the stop returns, so without this rule the session host would treat the disconnect as a crash, fail to restart it against a stopped container, and report a terminal task failure that races the recovery. The session host's eviction fence (`PrepareEviction()` in `internal/acp/session_host_eviction.go`, raised before the stop) is therefore read on both crash paths: a prompt disconnect (`finishPromptAttemptWithError`) and a process exit (`monitorProcessExit`) are parked while it is up, with no restart, no `agent_restart_failed` error and no task callback. The recorded eviction stops the host with `StopForEviction()`, which ends any in-flight prompt with the `evicted` stop reason; the task completion callback posts nothing for it, so the eviction callback's `interruptedWork` decides what resumes. If the intent is never committed, the fence's rollback replays the parked handling as an ordinary crash, so a genuine crash is never hidden. An unmanaged session's prompt deadline (`ACP_PROMPT_TIMEOUT`) that lands while the fence is up is parked the same way (`triggerPromptForceStopIfStuck`). Parking is bounded: if the eviction has not stopped the host within `EVICTION_PARK_TIMEOUT` (for example `docker stop` keeps failing, or the intent was superseded without stopping the host), the parked handling replays as an ordinary crash rather than leaving the task in progress indefinitely; a later eviction callback can still resume the conversation.

An evicted workspace exposes **Start** and **Restart** in the workspace list. Resource and OOM eviction callbacks also start a fenced, idempotent recovery through ordinary placement, excluding the unhealthy source node. Duplicate callbacks converge on the same recovery task, while stale generations are rejected. The callback's recovery work is registered with `waitUntil` (`completeEvictionRecovery()` in `apps/api/src/routes/projects/workspace-eviction-callback-recovery.ts`), so the wake still starts if the agent's callback client times out and disconnects mid-request; the response still waits for it, so a retryable refusal reaches the agent. Before stopping, the agent records whether a prompt or background work is still in flight and closes prompt admission on that runtime. Recovery continues interrupted work in both task and conversation modes: as the first prompt of a fresh session, or as a durable SAM message after a saved session is restored and handed over. A session known to have returned control to its human with no work in flight receives no continuation. If an older agent or already-lost harness cannot supply that evidence, the continuation asks the agent to reconcile its transcript and workspace, respect newer human directions, avoid repeating external actions, and remain idle if its work had already finished. Explicit restart checks current membership, credentials, quota, and node capacity before allocating a new reservation and runtime generation. Delayed callbacks from an earlier generation cannot evict the restarted workspace. If restart fails before the VM request is dispatched, only that attempt’s compute interval is closed and the original evicted generation is restored; retry checks admission again. A failed response after dispatch leaves the new generation, reservation, and metering active until the runtime outcome is known, because the VM may already have started.

### ACP Gateway

Implements the Agent Communication Protocol for AI coding agents:

1. **Initialize** — establish protocol version and capabilities
2. **NewSession** — create a session with working directory and MCP servers
3. **Prompt** — send user prompts, receive streaming responses

Responses are serialized via `orderedPipe` to prevent token reordering from concurrent notification dispatch.

Multiple agent sessions can share one workspace container. Each Docker agent launch receives a unique process ownership marker and a captured launch-root identity before the adapter starts. Stopping or restarting a session signals only its proven processes and captured descendants, with PID start-time checks before signalling. Cleanup includes surviving children after the Docker client exits; it does not match other sessions by adapter command name.

The launcher caches successful capability probes per container ID, launch user and PATH. Failed probes are retried on later launches. When `setsid --wait` is available, a private Linux session and a small shell supervisor also clean children that clear their environment and become orphaned before Stop. Images without `setsid`, including implementations without `--wait`, still launch normally using the marker and captured ancestry. This fallback cannot recover an environment-cleared child whose ancestry was already lost before capture. A NUL-safe `grep -Fxlz` enables one batch environment scan per cleanup phase; `tr` is not required. Without that grep capability, cleanup uses the captured root, descendants and any proven private session. Missing capabilities produce a warning with the container ID and reason, never broader command matching. If `/proc` itself is unavailable, the adapter launches directly and cleanup reports that ownership cannot be established.

### JWT Validator

Validates workspace and node-management JWTs using the API's JWKS endpoint:

- Fetches public keys from `/.well-known/jwks.json`
- Caches keys with periodic refresh
- Enforces workspace claims on workspace-scoped routes
- Enforces node-scoped management tokens on node-wide diagnostic routes

## Callback failures

Node identity callbacks (`/ready` and `/heartbeat`) stop node-wide reporting only
when the response matches SAM's JSON error contract: `application/json`, a
nonempty `message`, and the matching `error` code for 401 (`UNAUTHORIZED`), 403
(`FORBIDDEN`), 404 (`NOT_FOUND`) or 410 (`GONE`). This is application-response
recognition over HTTPS, not a signed revocation protocol
(`internal/server/callback_terminal.go:isSAMNodeRejection`).

HTML browser challenges and other unrecognized responses remain transient. The
heartbeat loop doubles its delay after a failure, up to `NODE_CALLBACK_RETRY_MAX`
(or the heartbeat interval if larger), and restores its normal interval after a
successful heartbeat (`internal/server/node_health_reporter.go:startNodeHealthReporter`).
Ready delivery retries up to `NODE_READY_MAX_ATTEMPTS`; exhausting that budget
leaves heartbeats running (`SendNodeReady` in the same file). Challenge pages do
not prove SAM revoked a node. Genuine SAM identity rejections still stop delivery;
project, workspace and task rejections keep their narrower scope.

Node error reporting uses the same SAM rejection contract as ready/heartbeat.
An HTML, unrelated JSON or oversized intermediary refusal leaves reports queued
and retrying with capped backoff. These unknown-authority refusals do not exhaust
the ordinary request-attempt budget; existing queue count, spool and retention
limits still bound storage. Genuine SAM identity rejection remains terminal.
Response bodies are excluded from failure diagnostics.

Workspace callback-token renewal, the sam-mcp token exchange and workspace
message delivery read refusals through the same recognition
(`internal/callbackresponse/rejection.go:ReadAnswer`). It accepts SAM's JSON
error contract for 400 (`BAD_REQUEST`), 401, 403, 404, 409 and 410; for 409 on
message delivery the code is `SESSION_MESSAGE_LIMIT_EXCEEDED`. A body longer
than the read limit is never treated as SAM's. Only a recognised refusal takes
its scoped stop:

- **Renewal** latches the workspace's credential as rejected
  (`internal/server/workspace_callback_token_renewal.go:classifyWorkspaceTokenRenewal`).
  Any other answer is retried on the renewal back-off (1, 2, 4, 8, 16 minutes,
  then every `WORKSPACE_CALLBACK_TOKEN_RENEWAL_RETRY_MAX`), which stays far inside the
  half of the token lifetime left when renewal starts.
- **sam-mcp exchange** stops for that session and keeps its current token
  (`internal/mcptoken/rotation.go:Classify`).
  Any other answer is treated like a server error and retried within the
  bounded rotation attempts.
- **Message delivery** holds rows on a refused credential (401), stops the
  session on 403/404/410, marks the message limit on 409 and drops only rows SAM
  rejected with 400 (`internal/messagereport/sender.go:handleBatchResponse`).
  Any other answer leaves the rows queued and retried with capped back-off
  inside the outbox size limit, also when rows are being sent one at a time
  after SAM refused their batch (`internal/messagereport/sender_rows.go`).
  During a chat session switch the old session's rows get one bounded attempt;
  if SAM gives no verdict they are kept in quarantine for export, as for any
  failed handoff (`internal/messagereport/session_switch.go`). Whether a
  refusal is SAM's is decided on up to 16 KiB of the answer;
  `MSG_RESPONSE_MAX_BYTES` only limits what is kept for diagnostics.

Bodies of unrecognised answers are not logged.

## Repairing node callbacks

The management-authenticated `GET /system-info` response includes optional
`callbackCredential.issuedAt`, `expiresAt`, and `persistedIssuedAt` Unix-second
timestamps, and `callbackCredential.restartCheck`, which is `true` on agents that check
their saved credential before a restart (see below). Compare them before repair, after repair and after agent restart to
confirm the replacement persisted. Missing fields mean unknown (including older
agents or an unreadable credential file); never treat them as zero. Credentials,
fingerprints and file paths are not returned. Public health does not expose them.

Operations can request **Repair node callbacks** (`repair_node_callbacks`) beside
**Restart VM agent**. A superadmin approves it through the existing approval card
or **Admin → Approvals**. The action accepts running managed VMs, including
unhealthy workspace and deployment servers; it does not mark them healthy. Only a
subsequent accepted heartbeat establishes recovery
(`operations-actions/repair-node-callbacks.ts:repairNodeCallbacks` in the API).

The control plane delivers a fresh node callback JWT in the body of
`POST /admin/repair-callbacks`, authenticated by its separate node-scoped
management JWT. The agent validates the management credential against SAM's JWKS,
then validates the replacement's issuer, audience, type, scope, node identity,
lifetime and the runtime's existing callback generation. An expired or rejected
old callback credential does not prevent management authentication. This is
renewal for the same host, so **the callback generation does not rotate**
(`internal/server/node_callback_repair.go:handleRepairCallbacks`,
`internal/auth/node_callback.go:ValidateNodeCallbackToken`).

The agent atomically replaces its configured `CALLBACK_TOKEN_FILE` at mode `0600`
before acknowledging repair, resumes node delivery and wakes the heartbeat loop.
Workspace and session revocations remain in force; the node pause preserves the
reporters' bounded queues. It does not restart the agent, sessions, containers or
applications. A delayed response from before repair cannot reject or overwrite
the repaired identity, including when a credential is redelivered unchanged
(`nodeCallbackIdentity`, `markControlPlaneCallbacksTerminalIfCurrent`,
`refreshNodeCallbackToken`). Regular heartbeat renewal also persists replacement
node credentials before adopting them.

## Restarting the agent safely

A restarted agent loads its node callback credential from `CALLBACK_TOKEN_FILE`. If that saved
credential cannot be loaded, is not valid for this node, belongs to an earlier callback
generation, or is about to expire, the new agent cannot report and the server goes silent.

`POST /admin/restart-agent` therefore requires a precondition body:

```json
{ "savedCallbackCredential": { "minValidSeconds": 3600, "callbackGeneration": null } }
```

`callbackGeneration` is the generation SAM holds for the node (`null` for VM nodes, which do not
rotate it); it must be present, and `minValidSeconds` is at most a week. The agent reads the saved
file under the lock that heartbeat renewal and callback repair take before they write it, then
validates it without that lock, because validation can fetch SAM's signing keys
(`restart_credential_check.go:savedCredentialRefusal`). It claims the restart only after taking
the lock again and finding the same credential in the file, still valid for `minValidSeconds`
from that moment (`restartClaimRefusalLocked`). After the claim, renewal and repair only replace
the file with a newer credential of the same generation, so the file stays valid
(`internal/server/self_restart.go:handleRestartAgent`). It answers `409` with a `reason` of
`saved_credential_unavailable`, `saved_credential_invalid`,
`saved_credential_generation_mismatch` or `saved_credential_expiring` and does not restart; `503`
when the credential was replaced between the check and the claim (ask again); a missing or
malformed body is `400`. The response never contains the credential.

**Restart VM agent** in Operations first reads `/system-info` and refuses, without asking the
agent to restart, when the server does not answer or its agent does not advertise
`restartCheck`. This also refuses older builds whose credential would have been fine, because SAM
cannot tell them apart from unsafe ones. It waits for the server as long as other operator
requests do (`NODE_AGENT_REQUEST_TIMEOUT_MS`), not the shorter background timeout. Each refusal
names its reason and the next step (usually **Repair node callbacks**, which saves a fresh
credential without a restart); there is no override
(`apps/api/src/services/operations-actions/restart-vm-agent.ts:restartVmAgent`).

The next agent starts 5 seconds after the last one has ended (`RestartSec`). The unit sets
`KillMode=mixed`, so systemd asks only the agent to stop and ends what it leaves behind as soon as it
is gone, after a restart as well as after a crash. The devcontainer CLI usually leaves an attached
`docker run --sig-proxy=false` client there for a workspace it started; it ignores SIGTERM, and ending
it does not touch its container. Servers created before this setting wait 90 seconds for that client
(`packages/cloud-init/src/template.ts`, `vm-agent.service`). An agent that is told to stop while it
still sets up the server finishes that first, or is ended after 90 seconds.

If the agent ends while it clones a repository, the next build of that workspace clones again
(`packages/vm-agent/internal/bootstrap/bootstrap.go:ensureRepositoryReady`).

### Coding-agent state directories

On rented VMs, injected runtime files under the configured container user's home are written as
that user. This includes home-relative paths, a non-secret `HOME` override, and configured
`CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `XDG_DATA_HOME` roots outside HOME, from the image or runtime
environment. System files still use the root writer. Existing owners and modes are not changed.
Directory aliases into HOME or a configured state root also select the agent user. A prospective
root write to an existing final-file symlink is refused with `unsupported_symlink`, leaving its
target untouched; inject into the intended destination directly instead.

Before Claude starts or receives a prompt, SAM checks that it can create a private directory and
file in `${CLAUDE_CONFIG_DIR:-~/.claude}/projects`, using the agent's effective user and environment.
It checks again after a prompt error, so a permission change during compaction is diagnosed too.
ACP disconnects go directly to crash recovery; the replacement agent is checked at startup.
The temporary entries are removed. A failure reports `agent_state_unwritable`, its phase (`startup`
or `prompt`), a logical folder name and a filesystem category such as `permission_denied` or
`not_directory`. It includes no file contents, environment values or raw stderr. If an injected
runtime file encounters an already unwritable folder first, the bounded error instead names the
`runtime_files` phase. SAM does not recursively change home-folder permissions to repair it.

This check is shared by rented VMs, Instant, and workspaces on people's own Linux machines and
Macs. Other harnesses do not write Claude's projects directory. A check that cannot run is
reported as `agent_state_check_unavailable` at startup; it does not establish a denied folder and
does not refuse the launch. The existing ACP initialization timeout bounds each check.

If the agent is intentionally replaced before an accepted message reaches it, SAM leaves the
task awaiting follow-up in both task and conversation modes and reports `agent_prompt_not_sent`.
The fixed notice asks the person to send the message again; SAM does not resend it automatically
or report a successful turn. The old request cannot publish prompting status for the replacement.
An error from an already invoked prompt keeps its existing failure classification.

### Private state files

At every start, just before the state store opens, the agent tightens its state folder, the
folder of `PERSISTENCE_DB_PATH` (`secureStateFolder` in
`packages/vm-agent/internal/server/state_files.go`, called from `openServerPersistence`; `Secure`
in `packages/vm-agent/internal/statefiles/statefiles.go`):

- The folder loses its read and write permission for other accounts, so they can pass through it
  to a folder they need but cannot list it.
- Every file directly in it becomes readable and writable by its owner only.
- The resource-history and diagnostic spool folders (`RESOURCE_HISTORY_SPOOL_DIR`,
  `ERROR_REPORT_SPOOL_DIR`) become private with everything in them.

It never adds a permission, follows no links, and refuses a sticky folder such as `/tmp` or the
root folder, for the state folder and the spool folders alike. Other
folders inside, such as the devcontainer image cache, keep their own modes. Each SQLite database
is created at mode `0600` before it is first opened, and SQLite gives the side files it creates
later (`-wal`, `-shm`) the same mode (`PrepareSQLite` in the same file). The agent logs the
resulting modes at start ("Agent state file modes"), without reading any file. A file the start
sweep cannot change is logged as an error and the sweep goes on. A database that cannot be made
private when it is opened is not opened: for the state store that stops the agent's start; the
event and metrics stores log the error and the agent runs without that database, as for any
open error.

### Durable workspace credential encryption

Managed agents using a callback file pin their existing boot-derived workspace
credential encryption key in `<PERSISTENCE_DB_PATH>.callback-key` (normally
`/var/lib/vm-agent/state.db.callback-key`). This is a private host file at mode
`0600`, under the persistence directory (see [Private state files](#private-state-files)). It contains key bytes,
not another bearer token. Existing encrypted workspace credentials remain
unchanged when the node callback file rotates. The key is pinned from the boot
credential before callbacks start, then lives as long as that host's database;
callback renewal does not rotate it
(`internal/persistence/callback_token_key.go:PinCallbackTokenEncryptionSecret`,
`internal/server/server_constructor.go:New`).

Back up the database and this key together in private operator storage. If an
established key is unavailable or mismatched, management, node heartbeats and
error reporting remain available. A durable node incident explains recovery.
Unreadable workspace ciphertext stays intact and affected workspace operations
are refused. Restore the paired key, or recover the exact key from the original
first-boot callback credential and verify the database fingerprint. If neither
is available, recreate the affected workspaces or replace the node. Fresh
workspace credential delivery cannot persist in this interim state (tracked in
idea `01MAV1136B9PJ78QZBENK857EP`). The debug package exports event and metrics
databases, not this key or the session database (`internal/server/debug_package.go`).
Standalone agents and own-machine supervisors/slots do not use this key-file
path or persist refreshed node callback credentials: their coding processes
share the server's user identity.

### Older agents

The new route exists only after the agent binary is updated. Worker deployment
or a service restart does not replace binaries already installed on managed
servers. Operations reports an old agent's `404` as unsupported. An operator must
upgrade such a server in place before using repair; it must retain deployment
role, private configuration, persistence and application data. Repair also
requires a configured callback credential file. Reachable transport and usable
JWKS remain prerequisites; this action cannot repair an expired origin TLS
certificate or an unreachable host.

## Credential lookup and sleeping-chat recovery

`SessionHost.fetchAgentKey` retries a temporary control-plane failure using
`callbackretry.Do`: at most six attempts within 30 seconds, with a five-second
per-request timeout. Backoff before attempts 2–6 is 1–1.5, 2–3, 4–6, 5–7.5 and
5–7.5 seconds (including jitter); the total deadline cancels requests and waits.
Missing credentials and authorization/resource refusals (401, 403, 404, 410)
stop immediately. The service settings `AGENT_CREDENTIAL_RETRY_TIMEOUT`,
`AGENT_CREDENTIAL_REQUEST_TIMEOUT`, `AGENT_CREDENTIAL_RETRY_INITIAL_DELAY`,
`AGENT_CREDENTIAL_RETRY_MAX_DELAY` and `AGENT_CREDENTIAL_RETRY_MAX_ATTEMPTS`
override those defaults when the VM agent starts.

If the lookup still cannot finish during a saved-session restore, the restore
endpoint returns HTTP 503 with `status: temporary_failure` and
`reason: agent_credential_unavailable`. It retains the saved ACP session and
caches that outcome; repeating the request does not reapply saved files or start
a fresh conversation. The VM TaskRunner ends that wake attempt and returns the
chat to sleep with the save and queued wake intact. Ordinary first starts share
the credential retries and retain their existing startup-failure policy when
there is no saved workspace.

The control plane holds queued delivery through startup error reports until the
VM handoff commits (`resolveVmPromptDeliveryTarget`). File restoration alone
does not clear sleep markers or replenish the wake budget: the guarded
`transitionToInProgress` transaction does both. Failed wakes remain subject to
the existing three-attempt burst limit, clean-failure cooldown and snapshot
expiry (`session-snapshot-recovery-budget.ts`). A spent burst ends the delivery
with a visible failure while retaining the event and save.

Existing VM agents receive the control-plane delivery hold and safe handoff
rollback; credential retries and saved-context preservation require a newly
provisioned node with the new agent. Busy nodes are not updated in place.
Instant's standalone agent also receives the credential retries and explicit
temporary restore response. Its container recovery owner still counts a longer
outage against its separate recovery limit and may fail the task on exhaustion;
the Instant re-sleep follow-up is tracked separately.

## Chats after an agent restart

A workspace outlives its VM agent: after a restart (Operations, a crash that systemd restarts, a
killed process) its container, its files and the coding agent's own conversation history are all
still there. Only what the agent kept in memory is gone. On a rented VM and on a person's own
machine the agent therefore keeps one file per chat and brings each chat back when it starts
again (`internal/server/session_restart_memory.go`, `session_restart_resume.go`). Instant
containers do not keep these files.

**What is kept, and where.** `<dir of PERSISTENCE_DB_PATH>/sessions/<sessionId>.json` (on a rented
VM `/var/lib/vm-agent/sessions/`), directory `0700`, files `0600`, owned by the user the agent runs
as. Each start also makes the folder and every file in it owner-only, in case an earlier run left
them looser (`secureStateFolder`). On a rented VM that is root, outside every container, so a coding
agent working inside its container cannot open the file; one that escapes a privileged devcontainer
reaches the host and could read it, like any other file there.
On a person's own machine the workspace's agent runs as the same user as the coding agent, so the
file is not out of the coding agent's reach there. Each file holds ids (workspace, chat, project,
task), the chat's settings (agent type, model, permission mode, effort, interaction deadlines, the
worktree if not the main checkout), its last requested status, the coding agent's conversation id,
and, on a rented VM, when the current turn began and when restarts cut off the last 21 turns (one more than the highest
continuation limit, so a limit of 20 can still stop a chat; `maxCutOffTurns`). It holds no credential: the agent fetches the chat's keys from SAM
when it starts the coding agent, as it does for any start. A chat whose model endpoint address
carries a user name, password or query is not kept at all, on a rented VM or an own machine, and
ends with the agent (`urlCarriesCredential`; an own machine used to keep and resume it); the node page shows an `agent_session.not_kept` event for it. On a rented VM a file is deleted when its chat is stopped, also when it
cannot be read (`saveRememberedSession`, `rememberSessionStatus`), and when its workspace is deleted
(`forgetRememberedSessions`); at start, files whose workspace was evicted, put to sleep or deleted
are removed (`recallSession`), and so are writes the previous agent left unfinished
(`removeUnfinishedWrites`). An own machine keeps a stopped chat's file so the chat can be resumed
there. A file that cannot be parsed or does not name its chat is recorded as the node event
`agent_session.settings_unreadable` and removed.

**At start.** The agent registers every remembered chat (on a rented VM before it serves HTTP; an own
machine's slot agent, which runs as `standalone`, right after, in `runStandaloneMode`), brings its workspace
back with status `running` and lists the chat as `starting`, so SAM's check for a dead agent host
(`probeTaskAgentHost`) reads it as alive (`ResumeRememberedSessions`). Each chat is then opened by
itself, in the background, after host setup has finished (setup restarts Docker, which would cut off
an agent started earlier). A chat its owner stopped or suspended stays so; a status changed while
the agent was coming back is read again before the agent is started.

**One coding agent per worktree.** Ending a `docker exec` client does not end its process in the
container, so after a killed VM agent the old coding agent may still be working. Before the first
coding agent starts in a workspace after a restart, the agent ends every coding agent an earlier
run left in that container, identified by `SAM_ACP_PROCESS_OWNER`
(`internal/acp/process_container_previous.go`, `endLeftoverAgentsAtStart`). It does so for every
workspace that has a remembered chat, after host setup, also when none of its chats is started again.

**Attempts and how long they take.** Each chat gets 10 attempts of at most 3 minutes, 10 seconds
apart, after host setup. With the default settings that is at most about 48 minutes: host setup up to
15 minutes (`SYSTEM_PROVISIONING_TIMEOUT`), 10 × 3 minutes of attempts, 9 × 10 s between them, and
before each attempt a report to SAM of up to 10 s (`ACP_ACTIVITY_REPORT_TIMEOUT`). A longer host
setup makes it longer. The first
nine reopen the conversation (`LoadSession`); the last starts the coding agent in a new conversation
on the same workspace, because a chat that answers without its history is better than one that is
gone. If that fails too, the chat is given up: it is no longer listed with a host. For a chat with
an open task that is how any stopped agent looks, and SAM ends the task (`task_agent_host_stopped`);
the chat says so. Otherwise the next message sent to it starts its agent again (`resumeForPrompt`),
and every such try names the same return, so the chat is told once that it could not be started. Each attempt is recorded as the node
event `agent_session.resumed_after_restart` or `agent_session.resume_failed`.

**What SAM is told.** Each attempt travels with the chat's activity report as `agentRestart`
(`attempt`, `elapsedMs`, `restored`, `error`, and the start of any turn the restart cut off); the
shape is pinned for both sides by `packages/shared/tests/fixtures/agent-restart-report-contract.json`.
While attempts remain the activity is `recovering`, and the chat shows **Agent restarting.
Messages will wait.** The final report is `idle`, whether the chat came back or was given up,
because SAM ends a chat whose agent reports an error, and this one can still be started. A chat
whose owner stopped it or put it to sleep during its return ends with a plain `idle` and no
`agentRestart` (`noteReturnEnded`), which only ends the capsule: neither "back" nor "could not be
started" is said. That `idle` is repeated like the final report, with the same bound, until SAM
answers; a repeat stops once the chat has an agent again, which then reports for itself, and the
node event `agent_session.return_end_unreported` records a report that never arrived. A chat that is back can take messages while that report is repeated, so each repeat says what its agent
is doing at that moment: `prompting`, with the turn's start, while it works on one
(`restartReportActivity`). SAM settles the return on a report that says `restored`, or on `idle`
(`handleAgentRestartReport`), so a late report never marks a working chat idle. The agent
repeats the final report, 10 times over about 7 minutes (`restartReportTries`); if SAM never accepts
it, the node event `agent_session.restart_unreported` records that, and a cut-off turn stays to be
reported after the next restart, unless a later turn finishes first. A repeat sent after a turn
finished, or after the chat was stopped, names no cut-off turn (`confirmRestart`). SAM redacts the reported reason
again before it shows and stores it. SAM keeps each report it acts on as an `agent.restart`
activity event (`apps/api/src/services/agent-restart-report.ts`), so a stuck restore can be found
from data. A try or give-up that arrives after a later report already settled the return changes
nothing and is not recorded (`handleAcpActivityCallback`).

**A turn that was cut off.** If the restart cut off a turn, SAM sends the chat one continuation
message through the same durable delivery as after an eviction (`queueRestoredSessionPrompt`), with
a line in the chat saying the agent restarted. The message that was being answered is never sent
again. A chat that came back in another checkout than the one it worked in (its worktree was
removed meanwhile) is not continued: the turn is given up for good, so no later restart reports it
either (`restoredReport`). SAM stops continuing by itself after `chat.restartContinuationLimit` cut-off turns (3) within
`chat.restartContinuationWindowMinutes` (60), and says so in the chat: the work itself may be what
brings the agent down. The window counts when each restart cut the work off, not when the turn began,
so a long turn cut off twice in a minute counts twice (`rememberCutOff`, `continueCutOffTurn`). The count starts over only when a turn finishes normally. A chat that has no
running task gets a line in the chat instead of a continuation.

**A turn is on record before SAM hears it was taken.** On a rented VM the agent saves the turn's
start to the chat's file, and reads it back, before it tells SAM a message was accepted, so a
restart at any moment after that still finds the turn and continues it (`AcceptPromptRecorded` in
`internal/acp/session_host_prompt.go`, `recordAcceptedTurn`). This holds for messages sent without a
delivery id too (a subtask message, an attention answer). A repeat of the same delivery is answered
as a duplicate only after that save. If the save fails (a full disk, for example), the message is
refused with `409 not_ready` and reason `turn_not_saved`; nothing runs and no turn is stopped
(`writeTurnNotSavedResponse`). For a message with a delivery id, SAM sends it again later with its
usual spacing (the `turn_not_saved` branch in `apps/api/src/services/vm-prompt-delivery-adapter.ts`).
If that refusal's answer is lost, SAM reads the receipt: a receipt still `accepted` was never
claimed, so the agent never ran the message, and SAM sends it again (`UnclaimedReceiptSchema` in
`apps/api/src/services/vm-prompt-delivery-adapter-schemas.ts`). An attention answer that is refused
is released, so the person can send it again, and so is one that finds no agent yet (`404`;
`apps/api/src/routes/chat-attention.ts`). A subtask message that is refused is put in the subtask
chat's mailbox and delivered from there, unless that write fails, when the sender is told to try
again (`send-message-to-subtask.ts` in `apps/api/src/durable-objects/sam-session/tools/`). A stop or cancel that ends the prompt while its turn is being saved wins, and the turn
is not saved (`admitOnRecord` in `internal/acp/session_host_attempt.go`). SAM's own housekeeping
question is not saved this way.

A chat's first prompt is saved the same way, with three shapes (`handleStartAgentSession` in
`internal/server/agent_session_start.go`). A plain start saves the turn before it answers `202`; if
the save fails it gets `503` and no agent starts. A start with a delivery id saves the turn before
it answers and is refused with `409 not_ready` / `turn_not_saved` if the save fails. A start that
carries a queued message on a wake answers `202` at once and starts the agent; the message is saved
when the agent takes it, before the receipt is claimed, and a failed save leaves the message open
for SAM to send again. Until the agent takes it, SAM's own send of that message is refused as not
ready, and afterwards it is answered as a duplicate. A repeat of the same queued start while the
first is still running is answered `202` without starting a second agent (`beginQueuedStart`). A
start that finds the agent already being selected by something else (another start, the browser,
a restart's resume or a restore) waits for that selection to finish and then goes on from the result:
it sends its prompt if the agent came up and reports a failed start if it did not
(`SessionHost.WaitForAgentSelection`). The agent's own crash restart is not such a selection, so a
start that arrives during one is reported failed, as before. A plain start that arrives while a
queued start of the same chat is under way leaves the chat to it, so SAM's recovery text and the
person's message are not both answered (`queuedStartUnderWay`). A plain start that arrives, or
comes back from waiting for a selection, after the queued start has finished is not held back and can
answer the message again. A
chat that is not kept across restarts has no file to save to; a chat whose file could not be written
when it began is kept, and its file is written with the turn or the message is refused.

**Messages sent meanwhile.** A queued message that finds no agent gets `404`, and SAM sends it again, at
most 5 minutes apart, for 60 minutes (`DEFAULT_PROMPT_DELIVERY_TTL_MS`). With the default settings
that is longer than the restart's attempts above take, so the message usually reaches a chat that
comes back. A longer host setup or a shorter `PROMPT_DELIVERY_TTL_MS` can let it expire first. Then
the chat says **Your last message did not reach the agent in time** with the reason, or, if the
message was being handed to the agent when it expired, that SAM could not confirm it arrived
(`showUndeliveredMessage`).

**Own machines.** On a person's own machine, Linux or Mac (`RESUME_SESSIONS_ON_START`), chats come
back as before: each attempt reopens the conversation, and nothing more. There is no fresh start as
the last resort (a chat whose coding agent never opened a conversation is not brought back), SAM
gets no restart report and is not told of a cut-off turn (a failed attempt is reported as an error,
as before), and a chat that was given up is not started again by its next message
(`fullRestartRecovery` in `internal/server/session_restart_platform.go`), until the restore is
proven on own machines (`tasks/backlog/2026-12-28-own-machine-restart-restore.md`). What the
sections above say about the kept files and listing a returning chat as `starting` applies there
too. Leftover coding agents are not ended on an own machine: its workspace agent does not run in
container mode, so it records no earlier agents to end.

**Older nodes.** Rented VMs are replaced, not updated in place. A node created before this change
keeps no files and brings nothing back: its chats end on a restart as before. An older agent sends
no `agentRestart` field, so SAM treats its reports as before; an older SAM ignores the field.

## Configuration

The agent reads the following environment variables. Cloud-init supplies node identity and callback configuration; monitoring values use these defaults unless overridden in the agent service environment:

| Variable                                         | Default                                       | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NODE_ID`                                        | —                                             | Unique node identifier                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `CONTROL_PLANE_URL`                              | —                                             | API Worker URL for callbacks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CALLBACK_TOKEN_FILE`                            | `/etc/sam/callback-token` on cloud-init nodes | Root-only file containing the callback JWT for authenticating callbacks. `CALLBACK_TOKEN` remains a legacy fallback for already-provisioned nodes/manual runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `CALLBACK_TOKEN_FD`                              | Unset; set by the service on an own Mac       | Inherited descriptor holding the agent's credential, read once at start and closed. Takes precedence over `CALLBACK_TOKEN_FILE` and `CALLBACK_TOKEN`; a descriptor that is unreadable, empty or holds more than 64 KiB stops the agent from starting.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `NODE_CALLBACK_REPAIR_BODY_BYTES`                | `16384`                                       | Maximum repair body size, capped at 1 MiB.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `NODE_CALLBACK_REPAIR_MIN_INTERVAL`              | `10s`                                         | Per-node minimum time between successful management repairs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `HEARTBEAT_INTERVAL`                             | `60s`                                         | Normal node heartbeat cadence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `NODE_CALLBACK_RETRY_MAX`                        | `1m`                                          | Maximum heartbeat backoff after transient failures; never shorter than the normal cadence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `NODE_READY_RETRY_INITIAL`                       | `5s`                                          | Initial delay between node-ready delivery attempts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `NODE_READY_MAX_ATTEMPTS`                        | `3`                                           | Node-ready attempt budget, capped at 10.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `LOG_LEVEL`                                      | `info`                                        | Log level: `debug`, `info`, `warn`, `error`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `LOG_FORMAT`                                     | `json`                                        | Output format: `json` or `text`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ACP_PROMPT_RETRY_MAX_RETRIES`                   | `2`                                           | Max transient provider prompt retries after the initial attempt                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ACP_PROMPT_RETRY_INITIAL_BACKOFF`               | `15s`                                         | Initial backoff before retrying transient provider prompt errors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ACP_PROMPT_RETRY_MAX_BACKOFF`                   | `2m`                                          | Max exponential backoff for transient provider prompt retries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ACP_CHECKPOINT_PREEMPT_GRACE`                   | `30s`                                         | Grace after ACP cancel/close before force-stopping the harness                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ACP_CHECKPOINT_PREEMPT_MAX_GRACE`               | `2m`                                          | Maximum `graceMs` accepted by the rollover endpoint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ACP_CHECKPOINT_ROLLOVER_TIMEOUT`                | `2m`                                          | Deadline for the complete stop, restart, and strict LoadSession operation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ACP_NOTIF_SERIALIZE_TIMEOUT`                    | `5s`                                          | Timeout for ACP notification serialization                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ACP_HARNESS_ACTIVITY_REPORT_DEBOUNCE`           | `750ms`                                       | Debounce window for coalescing ACP harness/tool-call activity reports before POSTing activity callbacks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `STANDALONE_CLONE_FILTER`                        | `blob:none`                                   | Git partial-clone filter for clones in containers, and on VMs for github.com and gitlab.com, where it is faster (`CloneFilterSpeedsUp`). Other hosts get a full clone. Every branch, tag and commit is present; old file contents download on first use, or at startup for Git before 2.17 (`completeClone`). `git fetch --refetch --no-filter --tags origin` (Git 2.36+) downloads everything. `off` forces full clones. The control plane sets this for containers only, from `CF_CONTAINER_CLONE_FILTER`.                                                                                                                                                                                                 |
| `GRACEFUL_SHUTDOWN_TIMEOUT`                      | `30s`                                         | Max time to wait for VM-agent HTTP server shutdown after SIGTERM                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SYSTEM_PROVISIONING_TIMEOUT`                    | `15m`                                         | Max time for workspace host provisioning before bootstrap                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `CF_IP_FETCH_TIMEOUT`                            | `10s`                                         | Timeout for fetching Cloudflare IP ranges during firewall provisioning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `BOOT_LOG_HTTP_TIMEOUT`                          | `10s`                                         | Timeout for boot-log callbacks to the control plane                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `MCP_SHORT_COMMAND_TIMEOUT`                      | `10s`                                         | Timeout for short MCP workspace probes such as branch and credential checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `MCP_DIFF_COMMAND_TIMEOUT`                       | `30s`                                         | Timeout for MCP diff-summary git commands                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `MCP_BUILD_PREPARE_TIMEOUT`                      | `30s`                                         | Timeout for MCP build/publish preparation probes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `JWKS_FETCH_TIMEOUT`                             | `10s`                                         | Timeout for VM-agent startup JWKS fetches                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ACP_CREDENTIAL_SYNC_TIMEOUT`                    | `10s`                                         | Timeout for ACP auth-file sync-back during shutdown                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ACP_RESTART_ATTEMPT_TIMEOUT`                    | `5m`                                          | Bounds one automatic agent restart attempt by the ACP process monitor                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ACP_ACTIVITY_REPORT_TIMEOUT`                    | `10s`                                         | Timeout for each ACP activity callback attempt                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ACP_USAGE_PROBE_TIMEOUT`                        | `10s`                                         | Bounds one post-turn provider usage probe (Codex rollout read or OpenCode Go usage request) that feeds the credential usage-limit windows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `OPENCODE_GO_USAGE_URL`                          | `https://opencode.ai/zen/go/v1/usage`         | OpenCode Go usage endpoint probed with the session's `OPENCODE_API_KEY` after each completed turn of an `opencode-go` session. OpenCode Zen has no balance API and is never probed Must be `https` unless the host is loopback (`localhost`, `127.0.0.1`, `::1`), because the probe sends the key as a bearer token; the probe never follows redirects.                                                                                                                                                                                                                                                                                                                                                      |
| `DEVCONTAINER_CACHE_ENABLED`                     | `false`                                       | Reuse built devcontainer images. SAM sets this on the machines it creates from the `devcontainerCache.enabled` admin setting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `DEVCONTAINER_CACHE_DIR`                         | `/var/lib/vm-agent/devcontainer-cache`        | Where the VM agent unpacks and writes devcontainer images it reuses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `DEVCONTAINER_CACHE_DOWNLOAD_TIMEOUT`            | `3m`                                          | Longest the VM agent spends fetching a stored devcontainer image before it builds without one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `DEVCONTAINER_CACHE_PUSH_TIMEOUT`                | `10m`                                         | Longest the VM agent spends storing a built devcontainer image, in the background                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DEVCONTAINER_CACHE_MIN_FREE_BYTES`              | `2147483648`                                  | Disk space the devcontainer cache leaves free; with less, the image is not fetched or stored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `AGENT_COPY_DIR`                                 | `/var/lib/vm-agent/agent-copies`              | Folder on a rented VM that keeps a copy of Claude Code and Codex for its next workspace containers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `AGENT_COPY_PREPARE_TIMEOUT`                     | `10m`                                         | Max time to prepare such a copy in the background                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `AGENT_COPY_INSTALL_TIMEOUT`                     | `2m`                                          | Max time to copy an agent into a container before the network install runs instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `AGENT_COPY_MIN_FREE_BYTES`                      | `5368709120`                                  | Free disk space needed before preparing a copy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `WORKSPACE_BUILD_QUEUE_DEPTH`                    | `1`                                           | Concurrent devcontainer build slots on each workspace VM. Only setups that can build an image take a slot: lightweight setups skip it, and so do restarts and rebuilds of a cloned repository with no devcontainer config; standalone agents never take it. A setup that skips the slot reports build-started exactly as a slotted one does (task-bound workspaces only: a node-ready re-dispatch carries no task, so it sends none). Supported values are `1` through `16`; invalid values do not enable additional build slots and fall back to the default one-slot behavior. New cloud-init nodes receive this from the Worker env; older agents that do not know it keep their built-in one-slot queue. |
| `DEPLOY_PREFLIGHT_COMMAND_TIMEOUT`               | `15s`                                         | Timeout for deployment preflight diagnostic commands                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `LOG_STREAM_PING_WRITE_TIMEOUT`                  | `10s`                                         | Write deadline for log-stream WebSocket ping frames                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `DEFAULT_RESOURCE_EVENT_BUFFER_SIZE`             | `64`                                          | Capacity of each bounded pressure/Docker event queue; positive integer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `DEFAULT_PSI_POLL_INTERVAL_SECONDS`              | `10`                                          | Linux memory PSI sampling interval, in seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `DEFAULT_CONTAINER_STATS_INTERVAL_SECONDS`       | `30`                                          | Docker resource statistics sampling interval, in seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `DEFAULT_PSI_MEMORY_SOME_WARNING_THRESHOLD`      | `25`                                          | Warning threshold for the maximum PSI some-memory avg10/avg60 percentage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `DEFAULT_PSI_MEMORY_SOME_CRITICAL_THRESHOLD`     | `50`                                          | Critical threshold for the maximum PSI some-memory avg10/avg60 percentage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `DEFAULT_PSI_MEMORY_FULL_WARNING_THRESHOLD`      | `10`                                          | Warning threshold for the maximum PSI full-memory avg10/avg60 percentage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `DEFAULT_PSI_MEMORY_FULL_CRITICAL_THRESHOLD`     | `25`                                          | Critical threshold for the maximum PSI full-memory avg10/avg60 percentage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `DEFAULT_EVICTION_DEBOUNCE_SECONDS`              | `30`                                          | Minimum cooldown between ResourceGuard eviction attempts, in seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `DEFAULT_EVICTION_SNAPSHOT_TIMEOUT_SECONDS`      | `120`                                         | Deadline for pre-stop ResourceGuard eviction snapshot capture, in seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `DEFAULT_EVICTION_DOCKER_STOP_TIMEOUT_SECONDS`   | `10`                                          | Grace period passed to `docker stop --time` during ResourceGuard eviction, in seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `DEFAULT_EVICTION_CALLBACK_RETRY_MAX_SECONDS`    | `300`                                         | Backoff cap for durable eviction callback retries, in seconds; the operation lease is a lower bound and can exceed this cap. Delivery starts on a later heartbeat                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `DEFAULT_EVICTION_RESOLVE_TIMEOUT_SECONDS`       | `5`                                           | Deadline for resolving a pressured Docker container to a workspace before eviction, in seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `EVICTION_FINAL_SNAPSHOT_TIMEOUT_SECONDS`        | `300`                                         | Deadline for the post-stop final eviction capture; on timeout the pre-stop capture is kept, in seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `EVICTION_PARK_TIMEOUT`                          | `15m`                                         | Go duration an eviction may own an agent exit (no restart, no task verdict) before the session host applies ordinary crash handling; must strictly exceed the combined Docker stop (including wait delay), final capture, failure reporting and recording budgets: `2.5 × DEFAULT_EVICTION_DOCKER_STOP_TIMEOUT_SECONDS + EVICTION_FINAL_SNAPSHOT_TIMEOUT_SECONDS + SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT + HTTP_CALLBACK_TIMEOUT` in consistent units (`360s` with defaults); invalid combinations are rejected                                                                                                                                                                                           |
| `SNAPSHOT_HELPER_MEMORY_LIMIT`                   | `1g`                                          | `docker --memory` value for a stopped-workspace snapshot helper; zero is rejected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SNAPSHOT_HELPER_PIDS_LIMIT`                     | `256`                                         | `docker --pids-limit` value for a stopped-workspace snapshot helper                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SNAPSHOT_HELPER_MIN_FREE_BYTES`                 | `1073741824`                                  | Free space the Docker root must keep after committing a source's writable layer for a helper                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `COMPOSE_OUTPUT_RETENTION_BYTES`                 | `65536`                                       | Retained tail of a deployment compose command's combined output, in bytes (valid range 1024–1048576)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `RESOURCE_HISTORY_SAMPLE_INTERVAL`               | `5s`                                          | Retained resource-history cgroup sampling cadence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `RESOURCE_HISTORY_CHUNK_INTERVAL`                | `15m`                                         | Retained resource-history chunk duration before upload                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `RESOURCE_USAGE_URL`                             | unset                                         | Where the agent of a chat on an own machine asks for its usage. Set only by the machine service; do not set it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `RESOURCE_HISTORY_SPOOL_DIR`                     | `/var/lib/vm-agent/resource-history`          | Node-local retry spool for resource-history chunks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RESOURCE_HISTORY_SPOOL_MAX_BYTES`               | `20971520`                                    | Max node-local resource-history retry spool bytes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `RESOURCE_HISTORY_UPLOAD_TIMEOUT`                | `10s`                                         | Deadline for one resource-history upload callback                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `RESOURCE_HISTORY_MAX_SAMPLES`                   | `4096`                                        | Max resource samples packed into one uploaded chunk                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `WORKSPACE_CALLBACK_TOKEN_REFRESH_RATIO`         | `0.5`                                         | Fraction of a workspace callback token's lifetime after which the agent renews it (clamped to 0.1–0.9)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `WORKSPACE_CALLBACK_TOKEN_RENEWAL_TIMEOUT`       | `15s`                                         | Timeout for one workspace callback token renewal request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `WORKSPACE_CALLBACK_TOKEN_RENEWAL_RETRY_INITIAL` | `1m`                                          | First backoff after a transient renewal failure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `WORKSPACE_CALLBACK_TOKEN_RENEWAL_RETRY_MAX`     | `30m`                                         | Renewal backoff ceiling; also the wait after the control plane answers "not yet due"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MCP_TOKEN_ROTATION_TIMEOUT`                     | `10s`                                         | Timeout for one SAM MCP token exchange after a restart or rebuild delivered a new workspace credential (VM agent's environment; an own machine's service does not read it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `MCP_TOKEN_ROTATION_MAX_ATTEMPTS`                | `3`                                           | Attempts per SAM MCP token on transient failures (5xx, 429, network); capped at 10 (VM agent's environment; an own machine's service does not read it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `MCP_TOKEN_ROTATION_RETRY_DELAY`                 | `1s`                                          | First backoff between exchange attempts; doubles per attempt (VM agent's environment; an own machine's service does not read it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `MCP_TOKEN_ROTATION_BUDGET`                      | `1m`                                          | Total time the exchange pass may delay a restart or rebuild before provisioning continues (VM agent's environment; an own machine's service does not read it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `MCP_TOKEN_RENEWAL_TIMEOUT`                      | `10s`                                         | Timeout for one SAM MCP token renewal request, made after a successful heartbeat                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `MCP_TOKEN_RENEWAL_RETRY_DELAY`                  | `1m`                                          | First delay before retrying a failed renewal (5xx, 429, 408, 401, a node-proof refusal, network, or any answer that is not SAM's JSON error envelope, such as an intermediary's page); doubles per failure                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `MCP_TOKEN_RENEWAL_MAX_RETRY_DELAY`              | `1h`                                          | Longest delay between renewal checks or retries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `MCP_TOKEN_RENEWAL_SETTLING_WINDOW`              | `5m`                                          | How long after the last harness background work or agent output a session still counts as busy, so a renewal restart waits (agents on the local SAM tools address are never restarted for renewal)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SAM_TOOLS_PROXY_ENABLED`                        | `true`                                        | Give devcontainer agents a local SAM tools address with no token; the VM agent adds the chat's token and forwards (`false` restores the direct configuration). Rented VMs only: on an own machine the machine service opens the listener                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SAM_AI_PROXY_LOCAL_ENABLED`                     | `true`                                        | Devcontainer agents that use SAM as their AI provider, or an own key at a custom address, call the model through the same local address, with a stand-in as their key; a Codex subscription renews its sign-in there. The VM agent adds the workspace's credential. Independent of `SAM_TOOLS_PROXY_ENABLED`, whose other settings apply to both. `false` restores the direct configuration and records each such start. Temporary. Rented VMs only: not applied on own Macs and own Linux machines, where the machine service carries the route (recorded as `switched_off_not_applied`)                                                                                                                    |
| `SAM_SLOT_AI_ROUTE`                              | unset                                         | Set by the machine service on an own machine's slot agent: `1` when the machine service carries the slot's AI calls and Codex sign-in renewal on the chat's SAM tools listener (own Macs and own Linux machines), `0` otherwise. Not an operator setting                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SAM_SLOT_AI_ROUTE_TIMEOUT`                      | `10s`                                         | Own Macs and own Linux machines: how long the slot agent waits for the machine service to open a chat's AI route                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SAM_TOOLS_FILTER_CHECK_INTERVAL`                | `15s`                                         | Own Macs: how often the machine service checks the packet filter rules that keep each chat's SAM tools port to its workspace, closing every listener when they are not in force, and reopens a listener that is missing. Read by `vm-agent machine run`; the service definition SAM installs sets none and an update rewrites it                                                                                                                                                                                                                                                                                                                                                                             |
| `SAM_TOOLS_FILTER_CHECK_OWNER_RETRY_WINDOW`      | `3s`                                          | Own Macs: how long that check tries its own test connection again while it is refused (under heavy loopback load some are), before the check fails. Read with the two below; a value that is not valid, or settings that together do not fit inside the check's 12 s bound, keep all three defaults with a warning. Read by `vm-agent machine run`; the service definition SAM installs sets none and an update rewrites it                                                                                                                                                                                                                                                                                  |
| `SAM_TOOLS_FILTER_CHECK_OWNER_RETRY_PAUSE`       | `100ms`                                       | Own Macs: the pause between those tries; shorter than the window                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `SAM_TOOLS_FILTER_CHECK_OUTSIDER_TRIES`          | `3`                                           | Own Macs: how many of the check's connections as another user must all be refused when its own connection needed more than one try                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SAM_ACCOUNT_CLEAR_RETIRE_AFTER`                 | `1h`                                          | Own Macs: how long every try must find something the account itself made (a process, cron or at job, login items record, System V object it made or mount), counted from the first that found it, before the number is retired for good. A check that could not look, an entry on SAM's folders, turned-off launchd jobs (kept back), and what another account could have put there (mail, an object given to it, a file in the shared folders), never retire one. Another value than a duration between `1s` and `24h` keeps the default. Read by `vm-agent machine run`; the service definition SAM installs sets none and an update rewrites it                                                           |
| `SAM_ACCOUNT_CLEAR_RETRY_MAX`                    | `30m`                                         | Own Macs: the longest wait between two tries to clear a workspace account that is not clear. Tries wait 1 minute, then twice as long each time up to this value; a try in which the walk for the account's files got further is followed by another after 15 s, which does not count. Another value than a duration between `1m` and `24h` keeps the default. Read by `vm-agent machine run`; the service definition SAM installs sets none and an update rewrites it                                                                                                                                                                                                                                        |
| `SAM_ACCOUNT_CHECK_TIMEOUT`                      | `2m`                                          | Own Macs: how long the check of what a workspace account left may run, after a release and before a new workspace gets the number; a check that runs out of time counts as one that could not look, so the number waits and is not retired. Values above `2m` act as `2m`, the bound of the whole clear; another value than a duration of at least `1s` keeps the default. Read by `vm-agent machine run`; the service definition SAM installs sets none and an update rewrites it                                                                                                                                                                                                                           |
| `SAM_CHAT_PROCESS_LIMIT`                         | `1024`                                        | Own Macs: the most processes a chat's account may run at once. The chat's agent sets it on itself (soft and hard `RLIMIT_NPROC`) before it starts anything, and does not start if it cannot. The machine service passes it to each chat at every start, from `/opt/sam/state/chat-process-limit` (root only); a missing or unreadable file, or anything but a whole number above zero, gives the default, and a number above `kern.maxprocperuid` (or the process's own hard limit, if lower) is lowered to it. Not applied elsewhere                                                                                                                                                                        |
| `SAM_ACCOUNT_CLEAR_LAUNCHD_LIMIT`                | `256`                                         | Own Macs: how many jobs a workspace account may have turned off in launchd for the clear to turn them on again when its workspace ends. An account with more keeps its number back, with a note that names the count, until an administrator turns them on, and is never retired for it; the clear turns none of them on. Another value than a whole number between `1` and `10000` keeps the default. Read by `vm-agent machine run`; the service definition SAM installs sets none and an update rewrites it                                                                                                                                                                                               |
| `SAM_ACCOUNT_CLEAR_LAUNCHD_LIST_BYTES`           | `1048576`                                     | Own Macs: how many bytes of launchd's list of a workspace account's turned-off jobs the clear and the check read, about 20,000 entries. A longer list keeps the number back, never retires it, and comes back only when an administrator removes the account's record and restarts the Mac. Another value than a whole number between `4096` and `67108864` keeps the default. Read by `vm-agent machine run`; the service definition SAM installs sets none and an update rewrites it                                                                                                                                                                                                                       |
| `SAM_ACCOUNT_SWEEP_TRY_TIMEOUT`                  | `1m`                                          | Own Macs: how long one try to clear a released workspace account waits for the walk for the account's files, which goes on without it; the next try waits again. Values above `2m` act as `2m`, the bound of the whole clear; another value than a duration between `1s` and `24h` keeps the default. Read by `vm-agent machine run`; the service definition SAM installs sets none and an update rewrites it                                                                                                                                                                                                                                                                                                |
| `SAM_ACCOUNT_SWEEP_PASS_TIMEOUT`                 | `3h`                                          | Own Macs: how long one walk for the files of released workspace accounts, with its checks, may run before it stops; its numbers then wait for the next walk. Another value than a duration between `1m` and `24h` keeps the default. Read by `vm-agent machine run`; the service definition SAM installs sets none and an update rewrites it                                                                                                                                                                                                                                                                                                                                                                 |
| `SAM_ACCOUNT_SWEEP_LIST_TIMEOUT`                 | `2h`                                          | Own Macs: how long one list of the folders open to everybody on the Mac's data volume may run; one that runs out keeps the numbers waiting, and the next list begins after 10 minutes. Another value than a duration between `1m` and `24h` keeps the default. Read by `vm-agent machine run`; the service definition SAM installs sets none and an update rewrites it                                                                                                                                                                                                                                                                                                                                       |
| `SAM_TOOLS_PROXY_RESPONSE_HEADER_TIMEOUT`        | `10m`                                         | How long the SAM tools proxy waits for the control plane's response headers; streamed bodies are not limited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SAM_TOOLS_PROXY_READ_HEADER_TIMEOUT`            | `30s`                                         | How long the SAM tools proxy waits for an agent's request headers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SAM_TOOLS_PROXY_MAX_IDLE_CONNS_PER_HOST`        | `16`                                          | Idle connections the SAM tools proxy keeps open to the control plane                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SAM_TOOLS_PROXY_INSPECT_TIMEOUT`                | `15s`                                         | How long one try at finding the devcontainer's network namespace and confirming it may take; a failed try is repeated once                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SAM_TOOLS_PROXY_IDLE_TIMEOUT`                   | `2m`                                          | How long the SAM tools proxy keeps an agent's idle keep-alive connection open; requests in flight are not limited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `MSG_SESSION_DRAIN_TIMEOUT`                      | `5s`                                          | Whole drain deadline before a warm workspace changes chat session; failed delivery is quarantined                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `MSG_QUARANTINE_MAX_SIZE`                        | `10000`                                       | Retained undelivered original rows per workspace; a full quarantine refuses a session switch without evicting rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `MSG_AUTH_RENEWAL_WAIT`                          | `15m`                                         | How long chat-message delivery may stay paused on a rejected workspace token before the pause is reported as an error; held messages are kept                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GIT_TOKEN_TIMEOUT`                              | `25s`                                         | Total time for fetching one Git credential from the control plane, across retries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `GIT_TOKEN_ATTEMPT_TIMEOUT`                      | `10s`                                         | Time for each attempt; can't be longer than the control plane's response-header timeout (10s)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GIT_TOKEN_MAX_ATTEMPTS`                         | `3`                                           | Attempts per Git credential fetch. Only network errors and HTTP 408, 429, and 5xx are retried; 401, 403, and other 4xx fail at once                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GIT_TOKEN_RETRY_DELAY`                          | `500ms`                                       | First delay between attempts; it doubles each time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RUNTIME_ASSETS_TIMEOUT`                         | `15s`                                         | Total budget for fetching runtime assets, including retries. The remaining provisioning deadline takes precedence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `RUNTIME_ASSETS_ATTEMPT_TIMEOUT`                 | `5s`                                          | Timeout for each runtime-assets GET, including response reading.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `RUNTIME_ASSETS_MAX_ATTEMPTS`                    | `3`                                           | Maximum attempts. Retries cover HTTP 5xx, network failures and interrupted responses. All 4xx fail immediately.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `RUNTIME_ASSETS_RETRY_DELAY`                     | `500ms`                                       | First retry delay, doubling thereafter. Nonpositive retry settings use their defaults.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GIT_CREDENTIAL_TIMEOUT`                         | `30s`                                         | How long the Git credential helper inside a workspace waits for a credential. Workspaces created before this default changed keep their old 5s helper until recreated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SECRET_EXEC_TIMEOUT_MS`                         | `600000` (10 min)                             | Default run time for an [`exec_with_secrets`](/docs/guides/secret-execution/) command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SECRET_EXEC_MAX_TIMEOUT_MS`                     | `3600000` (1 h)                               | Longest run time a command may ask for                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SECRET_EXEC_OUTPUT_BYTES`                       | `65536`                                       | Output kept per stream (stdout and stderr), from the start                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SECRET_EXEC_MAX_ACTIVE`                         | `8`                                           | Commands that can run at once on one VM agent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SECRET_EXEC_MAX_ACTIVE_PER_WORKSPACE`           | `6`                                           | How many of those one workspace may hold, so other workspaces on the machine always have room                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SECRET_EXEC_MAX_WAIT_MS`                        | `8000`                                        | Longest a start or status call waits (`waitMs`) for a command to finish. Keep it below the API's `WORKSPACE_TOOL_TIMEOUT_MS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### Approved commands

The VM agent runs approved commands in the agent's existing workspace container.
It checks the task identity, active workspace and clean Git commit before launching
the command. Setup runs without the reserved key. Commands run and are redacted by the same
code as `exec_with_secrets` (`execInSession` and `redactCredentialText` in
`internal/server/session_exec.go`): the key is replaced, with or without its surrounding whitespace, as is each line of 20 or
more characters of a multi-line key. Other text that looks like a generated credential is masked too. For approved
commands only, so is what follows a word such as `password:` (`maskApprovedOutput` in
`internal/server/approved_commands_execution.go`). All of it happens before output is stored or sent. A partial, encoded
or altered copy of the key is not caught. Other processes in the container could
read the key during a run. If the control plane refuses a result because of its output, the VM agent reports the outcome
with a note in the output's place (`finishApprovedCommand` in `internal/server/approved_commands_callbacks.go`).

| Variable                                 | Default   | Description                                                                                                                              |
| ---------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `APPROVED_COMMAND_MAX_TIMEOUT_MS`        | `3600000` | Longest allowed run, including setup and Git checks                                                                                      |
| `APPROVED_COMMAND_MAX_ACTIVE`            | `8`       | Concurrent attempts per VM agent, including completion reporting                                                                         |
| `APPROVED_COMMAND_BODY_BYTES`            | `1048576` | Maximum start request or callback response size                                                                                          |
| `APPROVED_COMMAND_OUTPUT_BYTES`          | `32768`   | Command output budget, split equally between the ends of stdout and stderr. SAM then keeps the last `approvedCommands.output` characters |
| `APPROVED_COMMAND_CALLBACK_TIMEOUT_MS`   | `10000`   | Time limit for one authorization or completion request                                                                                   |
| `APPROVED_COMMAND_CALLBACK_RETRY_MS`     | `5000`    | Pause between completion attempts                                                                                                        |
| `APPROVED_COMMAND_CALLBACK_MAX_ATTEMPTS` | `3`       | Total completion attempts per run, including retries after restart                                                                       |
| `APPROVED_COMMAND_RECOVERY_TIMEOUT_MS`   | `120000`  | Total time available to reconcile jobs at startup                                                                                        |
| `APPROVED_COMMAND_RECOVERY_BATCH_SIZE`   | `100`     | Stored jobs read per page during recovery                                                                                                |

With the defaults, the VM allows up to 40 seconds to report a result. If it
loses the acknowledgement, SAM can query the saved result by run ID. If SAM refuses
the output, the VM reports the result without it. Recovery
never repeats the command. A run interrupted by a restart requires a new request.

### Log Retrieval Settings

| Variable                      | Default | Description                        |
| ----------------------------- | ------- | ---------------------------------- |
| `LOG_RETRIEVAL_DEFAULT_LIMIT` | `200`   | Default entries per log page       |
| `LOG_RETRIEVAL_MAX_LIMIT`     | `1000`  | Max entries per log page           |
| `LOG_STREAM_BUFFER_SIZE`      | `100`   | Catch-up entries on stream connect |
| `LOG_READER_TIMEOUT`          | `30s`   | Timeout for journalctl reads       |
| `LOG_STREAM_PING_INTERVAL`    | `30s`   | WebSocket ping interval            |
| `LOG_STREAM_PONG_TIMEOUT`     | `90s`   | WebSocket pong deadline            |

## Building

```bash
cd packages/vm-agent

# Build all platforms
make build-all

# Build for specific platform
GOOS=linux GOARCH=amd64 go build -o bin/vm-agent-linux-amd64 .
```

Output binaries:

- `vm-agent-linux-amd64` — production (x86)
- `vm-agent-linux-arm64` — production (ARM)
- `vm-agent-darwin-amd64` — local testing (Intel Mac)
- `vm-agent-darwin-arm64` — [people's own Macs](/docs/guides/own-machines/) (Apple silicon)

### Runtime-assets startup retries

A brief control-plane read failure is retried before startup fails. The agent retries only the asset read; it creates the workspace and starts the agent once. Failed response bodies and runtime secrets are excluded from diagnostics. Authorization failures remain immediate.

The default three attempts allow two backoffs of 0.5 and 1 second. Three full five-second attempts plus backoff would take 16.5 seconds, so the 15-second total deadline cuts the last attempt short. Thus the entire read takes at most 15 seconds (at most ten seconds beyond one full five-second attempt), or less if provisioning is cancelled or its remaining budget expires. With overrides, the ceiling is the smaller of the remaining provisioning budget, `RUNTIME_ASSETS_TIMEOUT`, and the sum of attempt timeouts plus backoffs. Large attempt-count overrides cannot extend that deadline. Standard release-version placement gates send new work to nodes running the updated agent; existing busy nodes drain normally.

### Recover undelivered messages after a session switch

Before a warm workspace changes conversations, SAM drains its pending messages while the old conversation is still linked. If delivery fails, the VM retains the original rows in its message database, including their original session and message IDs. Late output from the old agent goes to the same quarantine.

The workspace owner can export these rows with `GET /api/workspaces/:id/message-quarantine?after=0` using their normal authenticated API session. Follow `nextAfter` while `hasMore` is true. Each entry contains the original message, sequence, quarantine time, reason, and successor session. If reporter startup was refused or a rejected session cannot fit in quarantine, export also includes held originals with reason `preservation_pending`. Export is read-only and does not replay messages into a different conversation. Preserve the export before destroying the node: quarantine survives agent restart and workspace recycling, but remains on that node's disk. It is also readable after workspace deletion while the node is reachable.

`MSG_QUARANTINE_MAX_SIZE` bounds retained rows separately from the active outbox. A switch that would exceed it is refused with its originals intact. If a permanently rejected session cannot fit, its originals remain in the separately bounded active outbox and the reporter stops repeating the rejected HTTP request. The maximum retained message rows are the active-outbox limit plus the quarantine limit (20,000 at the defaults); existing rows are never evicted to satisfy a reduced limit. Quarantine events and shutdown warnings include the workspace, old and new session IDs, and row count. The default 5-second drain shares one deadline across up to 10,000 pending rows (at least 200 HTTP batches at the default batch size); rows that cannot be delivered within that budget remain quarantined.
