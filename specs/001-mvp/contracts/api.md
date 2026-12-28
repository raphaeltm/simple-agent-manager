# API Contract: Simple Agent Manager MVP

**Feature**: [spec.md](../spec.md) | **Plan**: [plan.md](../plan.md)
**Phase**: 1 - Design
**Date**: 2026-01-24
**Updated**: 2026-01-25
**Base URL**: `https://api.{domain}`

## Overview

RESTful API for managing AI coding workspaces. Authentication varies by route: browser routes use
the normal authenticated browser session, runtime callbacks use scoped callback JWTs, and other API
routes use the bearer-token contract described below.

---

## Authentication

All requests must include the `Authorization` header:

```
Authorization: Bearer {API_TOKEN}
```

**Error Response** (401 Unauthorized):

```json
{
  "error": "Unauthorized",
  "message": "Invalid or missing API token"
}
```

---

## Endpoints

### Project network activity

`GET /api/projects/:id/network-audit` requires project access. Collection is automatic for supported project workspaces.
Returns `retentionDays` (1–7), `coverage`, `truncated`, `rows` (host, port, connections, sentBytes, receivedBytes,
firstSeen, lastSeen, sessionIds) and `previews` (source country, port, requests, lastSeen).
Times are epoch milliseconds. Results cover at most 100 newest uploads within seven days
and 64 recent entries per list by default (configurable from 1 to 128). Resource history samples separately carry optional
`networkSentBytes` and `networkReceivedBytes` deltas from isolated Linux workspaces.

Use the optional `filter` query parameter to match a host substring, preview country or exact port
within the latest 100 uploads. `matchingDestinations` and `matchingSources` count matches before
the display limit. In `sessions_read`, use `method: "resource_history"`, `projectNetworkAudit: true`
and optional `networkAuditFilter`.

`POST /api/projects/:id/workspace-network-audit` accepts a node or workspace callback token.
The JSON body carries `workspaceId`, `nodeId` (required for node tokens), `chunkSequence`,
`startedAt`, `endedAt` and `networkAudit` with `rows`, optional `previews` and `truncated`.
Each outgoing row may include its originating `sessionId`. Preview counts are workspace-wide.
A successful write returns 200. Retry the same batch on 503 (clock ahead) or storage failure.
A 410 means the report has expired. This callback is independent of resource history uploads.

### ACP interaction foundation and runtime permission bridge

These routes exist for the durable ACP interaction foundation. New interaction creation remains
disabled while `ACP_INTERACTIONS_ENABLED=false`; existing records remain readable and serviceable.
The Worker includes a versioned `acpInteractions` object in every agent-session start request. The
VM agent only creates permission interactions when that per-session contract is enabled; missing,
disabled, invalid, or unsupported contracts cancel the ACP permission request explicitly.

The start request uses this additive runtime contract (values shown are the centralized defaults):

```json
{
  "acpInteractions": {
    "enabled": false,
    "protocolVersion": 1,
    "permissionDeadlineMs": 1800000,
    "maxDeadlineMs": 14400000,
    "deadlineMarginMs": 60000,
    "requestMaxBytes": 32768,
    "optionsMaxCount": 16,
    "optionIdMaxChars": 128,
    "optionNameMaxChars": 200,
    "receiptLimit": 256,
    "responseMaxBytes": 65536,
    "settleRetryDelaysMs": [1000, 5000, 30000, 120000, 300000],
    "settleRetrySteadyMs": 300000
  }
}
```

Conversation-mode sessions use the separately configured conversation deadline in the serialized
`permissionDeadlineMs` field. The global default remains disabled. The VM rejects unknown protocol
versions and invalid or incomplete enabled contracts rather than inferring local defaults.

- `POST /api/projects/:projectId/workspaces/:workspaceId/acp-interactions` creates an
  interaction. It requires a workspace-scoped callback JWT; project, workspace,
  chat-session, and running agent-session identity are resolved server-side.
- `POST /api/projects/:projectId/workspaces/:workspaceId/acp-interactions/:interactionId/settle`
  records runtime cancellation or completion under the same callback-JWT binding.
- `GET /api/projects/:projectId/sessions/:sessionId/interactions` returns a safe snapshot.
  Project members without session ownership receive generic pending summaries only.
- `GET /api/projects/:projectId/sessions/:sessionId/interactions/:interactionId` returns
  decrypted detail only to the session creator and uses `Cache-Control: private, no-store`.
- `POST /api/projects/:projectId/sessions/:sessionId/interactions/:interactionId/answer`
  requires `task:write`, session-creator ownership, and the exact configured app Origin.
  The accepted decision is committed before no-wake delivery is attempted.
- `POST /workspaces/:workspaceId/agent-sessions/:sessionId/interactions/:interactionId/answer`
  is the dedicated runtime answer endpoint. It requires a node-management JWT whose workspace and
  node claims match the route and active runtime. Its JSON body contains `protocolVersion`, the same
  UUID `interactionId` as the route, UUID `generation`, `runtimeIdentity`, a `decision` of
  `selected_option`, `declined`, or `cancelled`, an exact `optionId` only for `selected_option`, and
  the durable `answerHash`. It returns a structural receipt status of `consumed`, `duplicate`,
  `conflict`, `stale_generation`, or `no_waiter`.

Runtime create/settle routes return `404` for mismatched workspace/project/session
binding, `409` for stale or conflicting state, and `410` for terminal workspaces.
Browser mutation routes reject callback/MCP bearer tokens because they require the
normal authenticated browser session in addition to the Origin check.

Permission requests use a fresh UUID generation for every ACP connection attachment. The VM agent
persists bounded option labels and structural tool metadata through the callback route, waits for
the durable answer, and accepts only an exact option ID. Create and wait share the exact outgoing
prompt attempt's cancellation/deadline even though the ACP SDK gives inbound permission callbacks
an independent connection context. An ambiguous create acknowledgement keeps waiting because the
durable create may already have committed. Raw tool input/content is never sent on the viewer
WebSocket or copied into the interaction payload. Runtime answers use the dedicated
node-management-JWT endpoint and an attempt-bound in-memory waiter/receipt registry; missing or stale
runtimes are never woken or recreated to consume an answer. Instant delivery forwards through the
already-running Durable Object container TCP port and never calls an SDK helper that can start the
container. A live runtime with no matching registry entry returns `no_waiter`; an absent or stopped
runtime returns an HTTP error before registry lookup.

### GET /projects/:projectId/library/:fileId/preview

Return an inline preview for supported project library files. Supported MIME
families are previewable images, PDF, Markdown, and HTML.

HTML preview safety contract: files stored as `text/html` MUST be returned as
`Content-Type: text/plain; charset=utf-8` with
`Content-Security-Policy: default-src 'none'`. The API preview response must
never serve generated HTML as `text/html`; clients that render HTML must fetch
the inert text and place it in a sandboxed iframe without same-origin access.

Unsupported MIME types return a client error without decrypting the file body.

### POST /vms

Create a new workspace.

**Request**:

```http
POST /vms HTTP/1.1
Authorization: Bearer {token}
Content-Type: application/json

{
  "repoUrl": "https://github.com/user/repo",
  "size": "medium",
  "name": "my-project"
}
```

**Request Body**:

| Field     | Type   | Required | Description                                   |
| --------- | ------ | -------- | --------------------------------------------- |
| `repoUrl` | string | Yes      | Git repository URL                            |
| `size`    | string | No       | VM size: `small`, `medium` (default), `large` |
| `name`    | string | No       | Custom workspace name                         |

> **Note**: Anthropic API key is NOT required. Users authenticate Claude Code via
> `claude login` in the CloudCLI terminal using their Claude Max subscription.

**Success Response** (201 Created):

```json
{
  "id": "ws-abc123",
  "name": "my-project",
  "repoUrl": "https://github.com/user/repo",
  "status": "creating",
  "size": "medium",
  "hostname": "ui.ws-abc123.vm.example.com",
  "accessUrl": null,
  "createdAt": "2026-01-24T12:00:00Z",
  "message": "Workspace is being created. This typically takes 2-5 minutes."
}
```

**Error Responses**:

| Status | Error                  | Description                             |
| ------ | ---------------------- | --------------------------------------- |
| 400    | `invalid_repo_url`     | Repository URL is malformed             |
| 400    | `invalid_size`         | Size must be small/medium/large         |
| 400    | `github_required`      | Private repo requires GitHub connection |
| 400    | `repo_not_accessible`  | Repo not in GitHub App permissions      |
| 503    | `provider_unavailable` | Cloud provider API is down              |

```json
{
  "error": "invalid_repo_url",
  "message": "Repository URL must start with https://"
}
```

---

### GET /vms

List all workspaces.

**Request**:

```http
GET /vms HTTP/1.1
Authorization: Bearer {token}
```

**Query Parameters**:

| Parameter | Type   | Description                 |
| --------- | ------ | --------------------------- |
| `status`  | string | Filter by status (optional) |

**Success Response** (200 OK):

```json
{
  "workspaces": [
    {
      "id": "ws-abc123",
      "name": "my-project",
      "status": "running",
      "accessUrl": "https://ui.ws-abc123.vm.example.com",
      "createdAt": "2026-01-24T12:00:00Z"
    },
    {
      "id": "ws-def456",
      "name": "another-project",
      "status": "creating",
      "accessUrl": null,
      "createdAt": "2026-01-24T12:30:00Z"
    }
  ],
  "count": 2
}
```

---

### GET /vms/:id

Get workspace details.

**Request**:

```http
GET /vms/ws-abc123 HTTP/1.1
Authorization: Bearer {token}
```

**Success Response** (200 OK):

```json
{
  "id": "ws-abc123",
  "name": "my-project",
  "repoUrl": "https://github.com/user/repo",
  "status": "running",
  "providerId": "12345678",
  "provider": "hetzner",
  "ipAddress": "159.69.123.45",
  "hostname": "ui.ws-abc123.vm.example.com",
  "accessUrl": "https://ui.ws-abc123.vm.example.com",
  "size": "medium",
  "createdAt": "2026-01-24T12:00:00Z",
  "lastActivityAt": "2026-01-24T12:45:00Z",
  "error": null
}
```

**Error Responses**:

| Status | Error                 | Description              |
| ------ | --------------------- | ------------------------ |
| 404    | `workspace_not_found` | Workspace does not exist |

---

### DELETE /vms/:id

Stop and delete a workspace.

**Request**:

```http
DELETE /vms/ws-abc123 HTTP/1.1
Authorization: Bearer {token}
```

**Success Response** (200 OK):

```json
{
  "id": "ws-abc123",
  "status": "stopping",
  "message": "Workspace is being stopped. This typically takes 30 seconds."
}
```

**Error Responses**:

| Status | Error                       | Description                  |
| ------ | --------------------------- | ---------------------------- |
| 404    | `workspace_not_found`       | Workspace does not exist     |
| 409    | `workspace_already_stopped` | Workspace is already stopped |

---

### POST /vms/:id/cleanup

Callback endpoint for VM self-termination. Called by the VM before self-destruct.

**Request**:

```http
POST /vms/ws-abc123/cleanup HTTP/1.1
Authorization: Bearer {token}
Content-Type: application/json

{
  "reason": "idle_timeout"
}
```

**Request Body**:

| Field    | Type   | Required | Description                                           |
| -------- | ------ | -------- | ----------------------------------------------------- |
| `reason` | string | Yes      | Reason for cleanup: `idle_timeout`, `manual`, `error` |

**Success Response** (200 OK):

```json
{
  "id": "ws-abc123",
  "dnsCleanedUp": true,
  "message": "DNS records removed. VM may now self-terminate."
}
```

**Notes**:

- This endpoint is called by the VM, not the UI
- Removes DNS records before VM self-destructs
- Idempotent: can be called multiple times safely

---

## GitHub Integration Endpoints

### GET /github/connect

Initiate GitHub App installation. Redirects user to GitHub.

**Request**:

```http
GET /github/connect HTTP/1.1
Authorization: Bearer {token}
```

**Response** (302 Redirect):

```
Location: https://github.com/apps/simple-agent-manager/installations/new
```

---

### GET /github/callback

GitHub App installation callback. Called by GitHub after user installs the app.

**Request**:

```http
GET /github/callback?installation_id=12345&setup_action=install HTTP/1.1
```

**Query Parameters**:

| Parameter         | Type   | Description                |
| ----------------- | ------ | -------------------------- |
| `installation_id` | number | GitHub App installation ID |
| `setup_action`    | string | `install` or `update`      |

**Success Response** (302 Redirect):

```
Location: https://app.{domain}/?github=connected
```

**Error Response** (302 Redirect):

```
Location: https://app.{domain}/?github=error&message=...
```

---

### GET /github/status

Get current GitHub connection status.

**Request**:

```http
GET /github/status HTTP/1.1
Authorization: Bearer {token}
```

**Success Response** (200 OK) - Connected:

```json
{
  "connected": true,
  "installationId": 12345,
  "accountLogin": "username",
  "accountType": "User",
  "repositories": ["username/repo1", "username/repo2"],
  "installedAt": "2026-01-24T12:00:00Z"
}
```

**Success Response** (200 OK) - Not Connected:

```json
{
  "connected": false,
  "connectUrl": "https://api.{domain}/github/connect"
}
```

---

### GET /github/repos

List accessible repositories from GitHub App installation.

**Request**:

```http
GET /github/repos HTTP/1.1
Authorization: Bearer {token}
```

**Success Response** (200 OK):

```json
{
  "repositories": [
    {
      "fullName": "username/repo1",
      "private": true,
      "defaultBranch": "main",
      "description": "My private project"
    },
    {
      "fullName": "username/repo2",
      "private": false,
      "defaultBranch": "main",
      "description": "My public project"
    }
  ],
  "count": 2
}
```

**Error Responses**:

| Status | Error                  | Description                      |
| ------ | ---------------------- | -------------------------------- |
| 400    | `github_not_connected` | No GitHub App installation found |
| 502    | `github_api_error`     | GitHub API unavailable           |

---

### DELETE /github/disconnect

Disconnect GitHub App (does not uninstall from GitHub).

**Request**:

```http
DELETE /github/disconnect HTTP/1.1
Authorization: Bearer {token}
```

**Success Response** (200 OK):

```json
{
  "disconnected": true,
  "message": "GitHub connection removed. App remains installed on GitHub."
}
```

---

## Common Error Format

All errors follow this structure:

```json
{
  "error": "error_code",
  "message": "Human-readable description",
  "details": {}
}
```

**Common Error Codes**:

| Code               | HTTP Status | Description                 |
| ------------------ | ----------- | --------------------------- |
| `unauthorized`     | 401         | Invalid or missing token    |
| `forbidden`        | 403         | Token valid but not allowed |
| `not_found`        | 404         | Resource does not exist     |
| `validation_error` | 400         | Request validation failed   |
| `provider_error`   | 502         | Cloud provider API error    |
| `internal_error`   | 500         | Unexpected server error     |

---

## Rate Limits

| Endpoint              | Limit | Window   |
| --------------------- | ----- | -------- |
| POST /vms             | 10    | 1 hour   |
| GET /vms              | 100   | 1 minute |
| GET /vms/:id          | 100   | 1 minute |
| DELETE /vms/:id       | 20    | 1 minute |
| POST /vms/:id/cleanup | 10    | 1 minute |

**Rate Limit Headers**:

```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 95
X-RateLimit-Reset: 1706097600
```

**Rate Limit Exceeded** (429 Too Many Requests):

```json
{
  "error": "rate_limit_exceeded",
  "message": "Too many requests. Please wait before retrying.",
  "retryAfter": 60
}
```

---

## Webhook Events (Future)

For future integration, workspaces will emit events:

| Event                | Payload               |
| -------------------- | --------------------- |
| `workspace.created`  | Full workspace object |
| `workspace.running`  | Full workspace object |
| `workspace.failed`   | Workspace with error  |
| `workspace.stopping` | Workspace ID          |
| `workspace.stopped`  | Workspace ID          |

---

## SDK Usage Examples

### JavaScript/TypeScript

```typescript
const API_URL = 'https://api.example.com';
const API_TOKEN = 'your-token';

// Create workspace (no API key needed!)
const response = await fetch(`${API_URL}/vms`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${API_TOKEN}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    repoUrl: 'https://github.com/user/repo',
    size: 'medium',
  }),
});

const workspace = await response.json();
console.log(`Workspace ${workspace.id} is ${workspace.status}`);

// After workspace is running, user authenticates Claude Code
// by running `claude login` in the CloudCLI terminal
```

### cURL

```bash
# Connect GitHub (for private repos)
# This returns a redirect URL - open in browser
curl -I https://api.example.com/github/connect \
  -H "Authorization: Bearer $API_TOKEN"

# Check GitHub connection status
curl https://api.example.com/github/status \
  -H "Authorization: Bearer $API_TOKEN"

# Create workspace (no API key needed!)
curl -X POST https://api.example.com/vms \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "repoUrl": "https://github.com/user/repo",
    "size": "medium"
  }'

# List workspaces
curl https://api.example.com/vms \
  -H "Authorization: Bearer $API_TOKEN"

# Delete workspace
curl -X DELETE https://api.example.com/vms/ws-abc123 \
  -H "Authorization: Bearer $API_TOKEN"
```

---

## OpenAPI Specification

Full OpenAPI 3.0 spec will be generated from route handlers and available at:

- `/openapi.json` - JSON format
- `/docs` - Swagger UI (optional, development only)

## Project event member controls

Active project members with `task:read` can `GET /api/projects/:projectId/event-subscriptions`
with `state`, `limit`, and `sessionId`, inspect `GET /:subscriptionId`, browse
`GET /api/projects/:projectId/event-channels`, and read `GET /event-channels/:channel/history`.
Subscription session filtering precedes the bounded SQL limit. Channel reads accept
`cursor` and `limit`; history discloses `watermark`, `hasMore`, and `retentionGap`.

`POST /api/projects/:projectId/event-subscriptions/:subscriptionId/cancel` requires
`task:write`, accepts only optional `reason`, and derives cancellation attribution
from the authenticated human. Human/agent-owned subscriptions can be cancelled;
policy/system/standing-watch ownership uses its separate control path. Cancellation
is idempotent and revokes pending canonical deliveries.

### Pinned Codex runtime download

`GET /api/acp/codex-runtime/download?release=<sha256>&os=linux&arch=amd64`
streams the exact reviewed public runtime archive from its immutable R2 key.
The release parameter is required and must match the server allowlist; Linux
amd64 is the only supported platform (glibc and Node 22+ are required at install).
Responses are 400 for unsupported release/platform, 404 before publication,
503 for unavailable storage or invalid artifact size, and 200 with immutable
cache headers for a published archive. Installers must verify the pinned SHA-256
before extraction or execution. This public binary endpoint grants no workspace
access and does not enable ACP features.

## MCP Channel Subscriber Roster

`list_channel_subscribers` accepts `{ channel, state?, cursor?, limit? }` for the verified MCP token's current project. An active task-backed agent/session with existing project `task:read` membership is required; caller-supplied project/owner/target overrides are rejected. No new credential scope or cross-owner mutation authority is granted.

The MCP text content wraps `{ result: { channel, subscribers, hasMore, nextCursor }, eventReadFence }`. Each subscriber contains only `subscriptionId`, `owner` (type/id/name), `target` (session/task/runtime/agent IDs), effective `state`, `expiresAt` and `createdAt`. Reasons, private filters, idempotency keys, payloads and delivery receipts are excluded. Subscription presence is not proof of reading, acknowledgment or action.

Filters must match all canonical channel publication dimensions: source `sam.agent_channel`, type `agent.channel.published`, subject type `agent_channel`, stable channel name and severity `info`, including exact, set and omitted dimensions. This is filter eligibility, not a guarantee that routing or wake delivery will occur. State defaults to `active`; `expired`, `cancelled` and `any` are supported. Elapsed expiry makes stored-active rows effectively expired without a write or cleanup sweep; cancelled rows remain cancelled.

SQL applies matching and state filtering before the configured event page cap (including default limits), fetches one lookahead row and orders by immutable subscription ID. `nextCursor` binds project/channel/state and the last returned ID; callers continue it unchanged with the same channel/state. Pages reflect current state, not a frozen snapshot. Invalid cursors and arguments return JSON-RPC invalid-params errors; revoked caller authority fails before disclosing results. Existing subscription get/cancel remains own-only.

## MCP Webhook Credential Claim

`create_trigger` accepts `sourceType: "webhook"`, an explicit project-local `agentProfileId`, and `webhookConfig`. It returns safe `webhookClaim` metadata (`claimUrl`, ISO `expiresAt`, `endpointUrl`, `headerName`, `method`, handling instructions), never a plaintext credential. REST creation and rotation continue returning credentials once.

### POST /mcp/webhook-claims/:claimId

Authenticate with the originating project/user/workspace/session MCP bearer token. Current active project `task:write` membership is required. Atomic redemption returns the installed credential as `text/plain` with `Cache-Control: private, no-store`, `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff`. Only its keyed hash is persisted.

Missing/revoked authentication returns 401; missing project capability returns 403; missing, expired, consumed, incorrectly scoped, disabled-trigger, or revoked claims return 404; MCP rate limiting returns 429. GET/HEAD never redeem. Concurrent redemptions have exactly one winner. Rotation clears pending claims and deletion cascades their removal. `WEBHOOK_CREDENTIAL_CLAIM_TTL_SECONDS` defaults to 600.

### Fresh VM boot failure callback

`POST /api/nodes/:id/boot-failure` accepts `{ "reason": "origin_ca_bootstrap" }` (also `vm_agent_download`) with an explicit node-scoped callback JWT. Only managed VMs before their first heartbeat/ready signal can record a failure. Returns `{ "accepted": true }` when recorded, `{ "accepted": false }` for a delayed report after startup, 401 for invalid/mismatched identity, 403 for wrong scope or unmanaged runtime, and 410 for terminal/missing nodes. Arbitrary diagnostics are not accepted. TaskRunner polls this signal and confirms failed-node deletion before a bounded fresh-VM replacement (default one).

### Lifecycle timing callback

- `POST /api/workspaces/:id/lifecycle-timings` — Workspace callback JWT; fixed bounded numeric lifecycle phase summary emitted to structured logs only. See `docs/notes/session-lifecycle-timings.md`.

## Scoped CLI project workflows

CLI public contracts are in `apps/api/src/openapi/sam-cli.ts` and `cli-workflows.ts`, generated as `apps/api/openapi/sam-cli.openapi.json`. `GET /api/projects/:projectId/operation-receipts` inspects the authenticated actor's keyed submit/prompt receipt. `POST /api/projects/:projectId/cli/profiles|skills` creates name/description metadata; `PATCH /api/projects/:projectId/cli/profiles|skills/:id` and `/cli/settings` accept only name/description plus `expectedUpdatedAt`. Unknown/mixed sensitive fields fail at the runtime schema boundary; updates use an atomic compare-and-set. Scoped profile/skill writes reject global targets. Keyed task submit and prompt delivery replay accepted responses and retain unknown reservations rather than resubmitting after a crash. See `docs/reference/cli-project-workflows` on the documentation website for operation effects, error and pagination contracts.

## Provider-limit task callbacks

`POST /api/projects/:projectId/tasks/:taskId/status/callback` retains workspace JWT authentication and current-workspace fencing. New VM agents report `errorMessage: "provider_limit_reached"` with optional `providerLimitResetsAt` (UTC epoch milliseconds), `providerLimitAgentSessionId`, `providerLimitCredentialGeneration`, and `providerLimitPromptAttemptId`. The additive `toStatus: "failed"` request remains readable by earlier control planes; the current control plane admits a durable provider wait instead of a terminal failure. It returns the current task with `admissionState`, `admissionReason`, and `admissionNextRetryAt`. Actual `sleeping` status follows verified sleep teardown, never precedes it.

For older agents, `agent_prompt_failed` only receives this treatment with a just-observed rejected window for the same unambiguous session credential. Auth rejection and ordinary failures retain their existing classification. A stale explicit session/generation callback is ignored. A late failed callback after verified task sleep does not terminalize retained work.

`promptSucceeded: true` on an error-free `executionStep: "awaiting_followup"` callback ends the consecutive wait episode and retires its scheduled continuation only when its immutable session, credential generation and prompt attempt identify the sole current running session and matching credential. `promptStartedAt` (UTC epoch milliseconds captured at acceptance) must be later than the rejection's observation, and the wait must not be blocked. Cancellation, checkpoint preemption and crash recovery do not send that success signal. Pending or admitted provider schedules are checked against the task's active wait identity before delivery; an obsolete continuation is not replayed.

Admission reads the existing credential-limit windows and holds before VM placement using the TaskRunner alarm. Credential selection is never changed; a retained recovery pin is checked at the authenticated agent-key injection boundary. A mismatched, absent or malformed recovery pin cannot return a substitute credential and blocks for review. No new service bindings or production fault-injection controls are added. The admin setting `operations.providerLimitResetWindowToleranceMs` controls the tolerance for rounded timestamps in one credential limit window (default 60,000 ms, integer range 0–300,000 ms). `pnpm test:e2e:provider-limits` uses only test processes and transport fixtures.

Admission rechecks immediately before the initial agent start. A rejection observed after provisioning uses a visible bounded in-place hold, retrying the same unstarted step after reset; its allocated runtime remains subject to the normal absolute compute ceiling. The existing VM start protocol requires a nonempty prompt and cannot create a snapshot-ready idle harness without delivering it. This late-admission fallback is an explicit verification/rollout gap; no new no-prompt VM protocol is implied. Durable indexed task wait intents close the admission gap while a credential observation write is pending or capacity-bound.

## Managed secret execution (MCP and VM Agent)

MCP tools `exec_with_secrets`, `exec_with_secrets_status`, and `exec_with_secrets_cancel` require a verified token with project, user, workspace and agent-session identity. `exec_with_secrets` accepts exactly literal `argv` or `command` plus explicit `bash`/`sh`, selected managed `secretNames`, optional absolute `cwd`, nonsecret `env`, positive `timeoutMs`, and optional `idempotencyKey`. It never accepts a caller-selected user, container, workspace or session.

The Worker checks session ownership and merges project → profile → skill stored env rows before decrypting selected secrets. Ordinary runtime-assets responses return `__SAM_SECRET_REQUIRES_EXEC_WITH_SECRETS__NAME__` for managed secret env entries. Runtime files keep existing delivery semantics.

Private node-management-authenticated VM endpoints:

- `POST /workspaces/:workspaceId/mcp/secret-exec` starts an idempotent, persisted job.
- `GET /workspaces/:workspaceId/mcp/secret-exec/:jobId?agentSessionId=...` reads its same-session snapshot.
- `POST /workspaces/:workspaceId/mcp/secret-exec/:jobId/cancel?agentSessionId=...` requests cancellation.

These endpoints are control-plane transport, not browser/public APIs. Responses contain `jobId`, `status`, `stdout`, `stderr`, `exitCode`, `timedOut`, `redacted`, `truncated`, and `execution` (`containerId`, `user`, `cwd`, `environmentMode`, optional selected `secretNames`, actor/session/workspace/project/task IDs, command mode/fingerprint and lifecycle timestamps for private audit). Statuses are `running`, `completed`, `failed`, `cancelled`, `timed_out`, and `interrupted`. Running output is empty. Cancel can initially return running; poll until terminal. Exact selected values are redacted before persistence and response. Restart interrupts active jobs without replaying them. Existing active session environments are not restarted/migrated; results disclose legacy env-file state.

Fresh agent-process startup overlays current session env assets on both runtimes; VM runtime files retain bootstrap delivery. Managed protected keys cannot regain harness/Git values: separate auth files remain usable, otherwise a collision fails startup clearly. Accepted jobs renew finite `sam_secret_exec` runtime-work activity through the existing session callback and clear/cancel their lease on completion or explicit session/workspace stop. Secret execution transport uses no-wake and disables timeout-driven container recovery.

### Follow-up chat attachments

`POST /api/projects/:projectId/sessions/:sessionId/prompt` accepts
`{ content, attachments?: [{ uploadId, filename, size, contentType }] }`.
Upload each file first using the existing task `request-upload` endpoint and its
presigned R2 URL. The caller must own the session and staged objects. Acceptance
persists attachment references with the durable message (202); the delivery
worker wakes the workspace, transfers files to
`/workspaces/.private/<uploadId>/<filename>`, then submits the prompt with those
absolute paths. Upload failures prevent prompt submission and remain retryable.
Staged objects remain available for delivery retries until the configured R2
`temp-uploads/` lifecycle expiry. Attachment messages require durable prompt delivery.

## Dynamic admin settings (Phase 1)

`GET /api/admin/settings` requires an active, approved superadmin and returns a fresh `{revision, settings, history}` snapshot. Settings include registry metadata, effective value/source and configured state; secret values are always null. Audit history contains key/action/actor/time/revision, never values.

`PATCH /api/admin/settings` accepts `{expectedRevision, changes: [{name, value}]}`. Null removes an override and reveals compatibility/default resolution. Validate the complete proposed configuration, including OAuth pairs, before an atomic D1 revision/CAS, settings/credential mutation and audit batch. Reject stale revisions with 409, invalid configuration with 400, unauthorized roles/statuses with 401/403, and unavailable authoritative storage with a sanitized service error. Successful saves return a fresh snapshot and invalidate local settings/OAuth caches. Token-authorized initial setup remains separate; legacy writers share revision/audit/invalidation.

Operational safety: cron/alarm legacy KV false or disabled vetoes enabled D1 settings. Explicit successful D1 enable clears that KV brake afterward; failure returns503 SETTINGS_PROPAGATION_UNCERTAIN, never a false rollback claim. Concurrent newer D1 disable remains effective. The D1 mutation/audit batch is atomic; subsequent KV propagation is not. Fresh admin snapshots read revision, values and history from the primary consistently or fail with503.

## External operational MCP controls

The user-level `/connect/mcp` registry exposes `sam_chat_status`,
`sam_chat_delivery_get`, `sam_chat_interactions`, `sam_work_changes`,
`sam_chat_jobs_list`, `sam_operation_get`, and non-destructive `sam_chat_interrupt`.
Session operational reads require current session-writer authority; they read only
persisted evidence and never contact/wake runtimes. Changes are coalesced snapshots;
job coverage is retained internal secret-execution response metadata, not generic
harness history. Unknown/stale/unsupported evidence is not completion proof.

`sam_chat_interrupt` requires `projectId`, `sessionId`, `requestKey`,
`expectedAgentSessionId`, and positive integer `expectedPromptStartedAt` from status.
It preserves the task/workspace and never falls back to unfenced cancellation.
Every `sam_agent_answer` still requires explicit user confirmation.

Private node-management transport:
`POST /workspaces/:workspaceId/agent-sessions/:sessionId/cancel-guarded`
accepts only `{ expectedPromptStartedAt: integer > 0 }`, within a bounded JSON body.
Management auth must bind the target workspace. It atomically matches the immutable
prompt epoch, cancels that attempt and stops only its captured process while holding
new-turn admission. Process-monitor recovery owns runtime status publication.
Responses: 200 `{status:"cancelled"|"idle"}`, 412 `{status:"turn_changed"}`, or 503
`{status:"unconfirmed"}` when termination cannot be confirmed. Invalid input is 400;
missing/invalid management authorization is 401/403. Older agents return 404 and
remain unsupported. No raw runtime error body is returned through the Connector.

## Workload identity

`GET /api/projects/:projectId/sessions/:sessionId/workload-identity` requires authenticated project membership and returns `{ issuer, jwks_uri, subject, ttl_seconds, claims }` for the current chat runtime, without signing a token. Missing chat is 404; missing workspace/runtime is 409. Claims are documented in the workload identity guide. Public discovery/JWKS live under `/oidc/.well-known/`. `exec_with_secrets` optionally accepts `oidc: { audience }` and injects `SAM_OIDC_TOKEN` only into its command.

## GitHub Trigger Queue and Routing

`POST` and `PATCH /api/projects/:projectId/triggers[/:triggerId]` accept the following optional
fields inside `githubConfig`, alongside `eventType` and `filters`:

| Field             | Type             | Default | Meaning                                                                     |
| ----------------- | ---------------- | ------- | --------------------------------------------------------------------------- |
| `subjectAffinity` | boolean          | `false` | Deliver same-repository, same-issue/PR events to this trigger's active run. |
| `queueMaxPending` | positive integer | `50`    | Maximum pending events waiting for capacity or prompt delivery.             |
| `queueTtlSeconds` | positive integer | `86400` | Absolute event lifetime before task creation or follow-up delivery.         |

Trigger detail/list responses include `queueStats: { queued, routed, dropped, unconfirmed?, retentionDays? }` for GitHub
triggers. `queued` counts current waiting/routing intents; other counts cover retained execution history. Execution responses can use `waiting`,
`routing`, `routed`, and `dropped`, alongside existing statuses, and expose `subjectKey`,
`queueExpiresAt`, `routedExecutionId`, `routedTaskId`, and `routedSessionId`.
`queue_full`, `queue_expired`, and `target_unavailable` explain definite drops. Terminal `delivery_uncertain` preserves the target audit, counts as unconfirmed instead of dropped, and never retargets. A routed execution has a
confirmed durable prompt receipt; a pending durable handoff stays `routing`. Audit state and
recipient identities are derived from the canonical execution record.

### GitHub draft filter preview

`POST /api/projects/:projectId/triggers/github/filter-preview` requires authenticated project task-read access. Body is `{ eventType, filters? }` using the shared GitHub configuration schema. Returns `{ limit, warning, deliveries: [{ id, eventType, action, receivedAt, matched: boolean | null, reason }] }`. Results are bounded by the GitHub recovery batch limit, scoped to the project's installation and repository; null means retained payload unavailable/invalid. No raw external content, prompt rendering, admission or replay occurs.

## Guided Agent Credential Setup

`POST /api/agent-credential-setup-sessions` accepts optional `agentType` (Claude Code
or Codex) for a personal default and rejects `projectId`.
`POST /api/agent-credential-setup-sessions/project` shares the creation logic but
requires a nonempty `projectId` plus optional `agentType`. Project selection requires
`secret:write` at creation and again before capture is saved. The server persists
scope through the setup session and saves through the shared encrypted
legacy/composable credential writer. Project saves pin the project account without
changing the user default. Invalid input is `400`; a different-scope active session
for the same agent is `409`, never reused. The same-scope existing session is
returned (`200`), newly created sessions are `201`, and exhausted setup capacity is
`202` (`no_capacity`). `GET /config` advertises supported `scopes`; project UI requires
explicit project support. A project request never falls back to the personal
endpoint: older API versions return `404` for `/project`, preserving safety during
deployment skew or rollback. See the public API reference for polling,
verification-code submission, and cancellation endpoints.

## Notification question reader

`GET /api/projects/:projectId/sessions/:sessionId/attention/:markerId`

Requires active project membership with `task:read` and an existing session. Returns only the
`needs_input` request scoped to both session and marker IDs, including settled requests:
`{ request: { id, reason, options, createdAt, resolvedAt, resolvedAnswer, expired, canAnswer },
session: { id, topic }, messages }`. `reason` is the full canonical saved question, rather than
the shortened notification body. No runtime is contacted and the GET never answers a question.
`canAnswer` requires a supported human-input source, current session-writer/project authority,
and an unexpired, unresolved request without an in-flight answer.

`context=true` adds preceding user/assistant messages assembled from their streaming rows, bounded before the request's
creation time. `limit` overrides the existing admin setting `collaboration.commentContextMessages` (default: 6),
subject to the existing `CHAT_SESSION_MESSAGE_MAX` ceiling. Empty, invalid or nonpositive query limits use that context setting. The existing comment-context row cap and Connector transcript character/scan bounds also apply; limited excerpts carry `truncated: true`. Empty
context is valid. Reads use existing archive-owner routing. Missing session/request returns
404; absent project capability is rejected by the standard membership/capability guards.
Answers continue through the existing `POST .../attention/:markerId/resolve`; fixed choices
must match the saved options exactly, and a request without options accepts a typed answer.

### Start or resume despite a recorded provider limit

`POST /api/projects/:projectId/tasks/:taskId/provider-limit/start-anyway` requires an approved authenticated task owner with project `task:write`. No body is required. Existing waiting admission holds return `202 { status: "starting", taskId }`. Waiting callback-origin holds on sleeping VM sessions return `202 { status: "waking", taskId }` after recording a bounded override for the same credential, profile and skill. Saved recovery requires current session-owner authority, an unexpired restorable sleeping snapshot and matching source credential generation. An existing waking claim is retained and its runner nudged; an unclaimed snapshot uses normal recovery. The operation does not re-post the original prompt or change accounts. A fresh provider rejection removes the override and parks normally. Changed, terminal or already-approved waits return `409`; another member returns `403`. An uncertain runner response retains the accepted override and claim and returns `409` asking the owner to refresh. Chat task embeds expose `providerLimitCanResumeAnyway` for the owner-facing **Resume anyway** control; the endpoint revalidates authority and snapshot eligibility.

### Resume a blocked provider-limit task

`POST /api/projects/:projectId/tasks/:taskId/provider-limit/resume` requires an approved, authenticated task owner with project `task:write`. No body is required. Returns `202 { status: "waking", taskId }` after accepting the current credential selection and starting recovery from the retained sleeping snapshot (or nudging a first-dispatch admission wait). Returns `403` for another member and `409` when the wait is no longer blocked, sleep is incomplete, or a snapshot cannot be restored. Repeated approval is fenced against the current wait; retained WIP is never discarded.

## Application build-context callbacks

These internal callbacks use a live workspace callback JWT, not a browser session:

- `POST /api/projects/:id/deployment-publish-jobs/:jobId/context/init`
- `POST /api/projects/:id/deployment-publish-jobs/:jobId/context/complete`

Both accept `{ attempt, sizeBytes, sha256, durationMs?, projectName? }`. Non-shadow Cloudflare jobs require the collected Compose project name; receipts bind it alongside size and SHA. Identity, environment and object key come from the authorized job; the job must use `executor=cloudflare`. Init conditionally changes `queued` to `collecting`, records the descriptor, and returns a short-lived presigned R2 PUT. Complete verifies HEAD size plus recorded digest metadata and conditionally changes `collecting` to `context_ready`, setting `queued_at`. Scope/attempt/descriptor mismatch or terminal state returns 409; invalid/missing objects return 400. Successful transitions and collection timing are recorded atomically in job history. SHA metadata is a source assertion; the builder verifies downloaded bytes before extraction. Non-shadow completion attempts Cloudflare admission, then cron drains queued jobs under atomic project/platform/class caps.

The node-management endpoint `POST /workspaces/:workspaceId/mcp/build-and-publish-jobs/:jobId/collect` accepts a source-owned job with `202`, then collects, spools, uploads, and completes one context from the devcontainer volume (VM) or `/workspaces` (Instant). `attempt` is required; optional `workingDir`, `buildInterpolationEnv`, `secretInterpolationKeys`, `maxBytes`, and `collectTimeoutMs` are supplied by the control plane. Missing legacy routes return an explicit unsupported capability result to callers. Existing node build/start routes are unchanged.

Shadow probes (`context_shadow=1`) are internal rows only. They cannot link a release, are excluded from publish status/cancel reads and public lifecycle events/counts, and terminalize through normal source callbacks or the existing sweep. The typed collection-mode setting defaults off; shadow kickoff is bounded and does not delay the normal node path or Cloudflare execution.

## Cloudflare publish-job callback identity

The existing publish-job events, artifact init/complete and compose release callbacks additionally accept a `publish-job` callback JWT bound to `{jobId,projectId,environmentId,agentProfileId,attempt}`. It expires at the persisted builder deadline and is valid only for the matching nonterminal, non-shadow Cloudflare job. Source-workspace/node liveness is not required. Other callback routes (including context uploads, registry credentials and token renewal) reject this scope.

`GET /api/projects/:id/deployment-publish-jobs/:jobId/spec` uses this job identity to return the verified context's presigned GET, size, SHA, Compose project name, non-secret build variables and secret key names. Job tokens cannot request another job or environment. Artifact keys use the exact job-and-attempt upload namespace. Release submissions from job tokens must include matching job ID, attempt, environment, profile and task; the legacy unfenced path remains workspace-token-only. Event updates fence the current attempt atomically, and event release metadata must reference the already-linked release.

### Explicit account linking

`POST /api/auth/account-link/request` accepts `{provider: "github" | "gitlab"}` with a human browser session and same-app Origin. A verified stored email and working system email sender are required. It sends a one-time, session/provider-bound email sign-in check (default five minutes) and returns `{success:true}`. The confirmation URL uses a fragment so proof does not enter HTTP referrers or access logs. A new request replaces that session/provider's previous proof.

`POST /api/auth/link-social` uses BetterAuth's existing static OAuth callback and accepts the confirmation proof as `additionalData.samLinkToken`. Linking refuses Google, missing/expired/replayed proof, another session, agent sign-in sessions and suspended users. The same live session, user, provider and proof deadline are rechecked before the OAuth callback mutates accounts (including existing-link token updates).

`POST /api/auth/unlink-account` accepts BetterAuth `{accountId}`. Only the caller's GitHub/GitLab accounts can be removed; removing the last provider requires usable verified email sign-in. The affected account owner receives a linked-provider security notification at their preserved SAM email. Explicit links may have a different provider email; future sign-ins preserve an already-verified SAM email. A lookup failure aborts sign-in rather than replacing identity.

GitHub repository errors distinguish `403 GITHUB_NOT_CONNECTED`, `401 GITHUB_REAUTH_REQUIRED`, `503 GITHUB_UNAVAILABLE`, `409 GITHUB_APP_NOT_CONFIGURED` and `404 FEATURE_UNAVAILABLE`. Only actual authorization failures request reauthentication; provider outages offer retry. Unverified provider-linked accounts receive a provider-sign-in note instead of an email code, and code redemption is refused without deleting links or sessions.

## Self-hosted repository credentials

### POST /api/projects/{id}/hosted-git/token

Available only on self-host installations using the local hosted Git backend. Requires an
approved, session-authenticated user. The `scope` query parameter is `write` for push access;
all other values (including omission) select `read`. Read requires `project:read`; write
requires `workspace:write` on the addressed project. No request body is required.

Returns `200` with `{ cloneUrl, host, username: "x", token, scope, expiresAt }`. `expiresAt`
is the token's expiry timestamp in ISO 8601 format. Use `username` and `token` as Git HTTP Basic
credentials; keep the short-lived token private. This personal token is not workspace-bound.

Returns `401` for missing authentication, `403` for insufficient capability, and `404` when
the project is absent or does not use this installation's local hosted Git backend. Cloudflare
Workers do not register this endpoint and return `404`; their Artifacts and forge behavior is unchanged.

### Reply to an inbox item

`POST /api/projects/:projectId/inbox/items/:ref/reply` accepts `{ content: string, attachments?: TaskAttachment[] }` and returns HTTP 202 with `{ ref, sessionId, status: 'queued', messageId, deliveryId }`. Requires an actable item with a source chat and the chat’s ordinary send authorization. The reply is queued durably before a pending permission is rejected; delivery retries the same rejection receipt and reaches the agent only after rejection succeeds. Other store statuses remain unchanged. The canonical transcript carries `inboxRef` in its tool metadata; item list and counts exclude items awaiting agent action, including team items for all members. Item detail adds `conversation: { replies, responses, nextReplyCursor, nextResponseCursor, hasMore }`, with canonical chat messages as replies and `InboxItemCommentThread` values as responses. `item.withAgent` marks an item awaiting agent action; `item.latestReply` is `{ userId, name, messageId, repliedAt }`. `replyCursor` continues earlier chat history; `responseCursor` continues later anchored response history. Both cursors come from the previous `conversation`. A rejected permission stays `status: 'done'` with `canAct: false`; `canReply: true` permits its conversation to continue. An agent response returns that settled conversation as nonblocking, without restoring permission buttons.

Reply retry recovery reuses a matching accepted delivery receipt. A prior in-flight or ambiguous delivery returns409 without another prompt. A fresh POST may resend a failed/expired delivery under a new ID; its old suppression ledger stays unchanged, so delivery outcomes never automatically resurface an item. Expiry is not proof of nonreceipt. Agent `update` atomically changes the ask and acknowledges replies through its captured watermark.

Agent `inbox_write` methods `respond` and `update` accept `replyMessageId`, required when replies are outstanding; `resolve` always requires it. The id comes from the received inbox reply’s delivery-only SAM header. Actions acknowledge only that exact observed reply. Resolve refuses while another reply is outstanding, and a concurrent human reply cannot reserve against an already-closed ask. No outstanding reply means an ordinary response or update needs no id.

Agent responses and updates return `withAgent`. When true, other replies remain outstanding: `inbox_read` method `get` on the item returns the source chat’s canonical `conversation` and `pendingReplyIds` visible on that page. Follow `replyCursor` / `responseCursor` with the returned conversation cursors to read more, including earlier failed deliveries. Reading acknowledges nothing; handle each observed reply explicitly before resolving the ask. Other chats’ existing item reads do not expose the source conversation.

Conversation pagination reads both streams initially. On continuation, supply only non-null returned cursors: `replyCursor` advances replies and `responseCursor` advances responses. An omitted stream is skipped on that continuation, preventing already-exhausted replies or responses from restarting. `hasMore` covers the streams requested in that call.

### GET /api/workspaces/:id/message-quarantine

Owner-authenticated, read-only export of VM-local undelivered message originals. Optional `after` is a nonnegative original outbox sequence (default `0`). Returns `{ messages, nextAfter, hasMore }`; each message retains its original message/session ID, content, metadata, timestamp, origin and sequence, plus `quarantinedAt`, `reason`, and `successorSessionId`. If reporter startup was refused or a rejected session is held at quarantine capacity, export also includes pending originals with an empty `quarantinedAt` and reason `preservation_pending`. Pages respect the reporter batch row/byte limits. Does not wake a sleeping runtime or replay rows. Export remains available for deleted workspaces while their node is reachable; destroying the node disk removes local retention.
