---
paths:
  - 'packages/vm-agent/**'
  - 'apps/api/src/routes/deploy-release-callback.ts'
  - 'apps/api/src/routes/projects/agent-activity-callback.ts'
---

# VM Agent Callback Routes Must Use Callback JWT Auth (ABSOLUTE RULE)

## The Problem

`projectsRoutes` applies `requireAuth()` + `requireApproved()` middleware via `use('/*', ...)`. This middleware validates **BetterAuth session cookies** — it does NOT recognize callback JWT Bearer tokens. When a VM agent route is placed inside `projectsRoutes` (or any subrouter mounted under it), every VM agent request gets a silent 401 because the VM agent authenticates with a callback JWT, not a session cookie.

This is the Hono middleware scoping leak described in `.claude/rules/06-technical-patterns.md`, applied specifically to VM agent → API callbacks.

## Incident History

This exact class of bug has caused production failures **five times**:

1. **2026-03-12**: Workspace callback routes leaked into session auth middleware (post-mortem exists)
2. **2026-03-25**: Deployment identity token route leaked (post-mortem exists)
3. **2026-05-12**: Task callback route leaked (post-mortem exists)
4. **2026-05-14**: Agent activity route — `reportActivity()` from the VM agent silently failed with 401 for every prompt cycle since the feature was introduced in PR #1002. The "Agent is working..." indicator in the UI never showed the real-time signal; it fell back to a 30-second message-based heuristic.
5. **2026-06-25**: Deployment release apply event route was left under the `/api/nodes` session-auth wildcard. VM agent apply-event callbacks used node callback JWTs and returned 401, leaving the deployment release event timeline empty.

## Hard Rule: VM Agent HTTP Callbacks NEVER Go Inside `projectsRoutes`

Any route that is called by the VM agent over HTTP with a callback JWT Bearer token MUST:

1. **Be defined in its own callback route file** under the route family it serves (for example `apps/api/src/routes/projects/agent-activity-callback.ts` for `/api/projects` callbacks or `apps/api/src/routes/deploy-release-callback.ts` for `/api/nodes` callbacks)
2. **Use `extractBearerToken()` + `verifyCallbackToken()`** for authentication — NOT `getUserId()` or `requireAuth()`
3. **Be mounted in `index.ts` BEFORE `projectsRoutes`** at the same `/api/projects` base path
4. **Include a comment** explaining why it's mounted before `projectsRoutes`

## Terminal Callback Classification

A terminal response has the scope of the identity that was rejected. Only a callback
bound to the node's own identity (for example `/ready` or `/heartbeat`) may stop
all node reporters. A `401`/`403`/`404`/`410` for one project, task, or workspace
must leave the node heartbeat, other projects' ACP heartbeats, error reporter, and
message reporters running. The 2026-09-25 multi-project outage came from a
project-scoped `410` latching the whole node for seven hours.

Callback JWT routes are not allowed to convert designed terminal callback states into server faults:

1. Expired, malformed, or otherwise unverifiable callback JWTs MUST return a designed auth status such as `401`, not an unhandled `500`. Keep callback signing-key import, JWKS, or storage failures as genuine `5xx` auth-system faults.
2. Callback routes targeting deleted, destroyed, stopped, missing, or otherwise tombstoned node/workspace resources MUST return a documented terminal callback response such as `410 Gone` or another VM-agent-terminal status (`401`/`403`/`404`/`410`) before mutating liveness or accepting writes.
3. Designed callback `4xx`/`410` responses MUST use non-error or bounded low-severity logging. They MUST NOT emit an error-level log or persisted platform error row for every retry attempt.
4. Tests for callback-route changes MUST include the discriminating control: a live node/workspace callback still succeeds through the combined app/router wiring.

## Every Credential Sink Checks the Workspace Lifecycle

The API refuses a workspace's callback token (AI proxy and workspace callbacks) and its MCP token
once the workspace stops being `creating`/`running`/`recovery` or its node starts ending. There is
no revocation list; each use re-reads D1. On the agent side:

- An agent process running during a stop or sleep will see 403 from the AI proxy, 401 from MCP and
  410 from workspace callbacks. Treat these as terminal for that workspace and do not retry in a loop.
- Callback tokens must carry `scope` and `iat`. The API mints every token; never construct one here.
- A restart or rebuild retires the previous runtime's credentials (credential generation, `cgen`).
  The control plane delivers the new runtime's token in the request body; install it
  unconditionally (not "later expiry wins"), exchange each session's sam-mcp token, then restart
  the agent process of every SessionHost of the workspace in place (their running processes hold
  the revoked credentials), all before provisioning (`workspace_mcp_token_rotation.go`,
  `workspace_reprovision.go` `restartSessionAgentsForWorkspace`,
  `SessionHost.RestartAgentProcessForCredentialRotation`). Never stop or remove the SessionHost:
  the control plane's task-liveness probe fails a task whose agent host is stopped
  (`task_agent_host_stopped`). Session MCP lists, overrides and task context are kept. On an own
  Linux machine or Mac the machine service exchanges the tokens it keeps (`rotateSamTools`) and the slot
  agent skips entries that are a stand-in at a local address (`acp.SamMcpEntryIsLocal`). Any local
  check that accepts a workspace JWT must also require the current token's `cgen`
  (`git_credential_callback_auth.go`).
- Full rule and tests: `.claude/rules/34-vm-agent-callback-auth.md`.

### How to Identify VM Agent Callback Routes

A route is a VM agent callback if ANY of these are true:

- The VM agent Go code constructs a URL for it (grep `packages/vm-agent/` for the URL path)
- The route's JSDoc says "VM agent reports..." or "VM agent calls..."
- The route expects `Authorization: Bearer <callbackToken>` (not a session cookie)
- The route has a `nodeId` field used for identity verification instead of `getUserId()`

### Current Extracted Routes (Reference)

| File                                       | Route                                                                                                                                                                  | Caller                                       |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `agent-activity-callback.ts`               | `POST /:id/acp-sessions/:sessionId/activity`                                                                                                                           | `session_host_reporting.go:reportActivity()` |
| `node-acp-heartbeat.ts`                    | `POST /:id/node-acp-heartbeat`                                                                                                                                         | VM agent heartbeat loop                      |
| `deployment-identity-token.ts`             | `POST /:id/deployment-identity-token`                                                                                                                                  | VM agent deployment identity flow            |
| `compose-image-artifacts-callback.ts`      | `POST /:id/compose-image-artifacts`                                                                                                                                    | VM agent compose artifact reporting          |
| `compose-publish-release-callback.ts`      | `POST /:id/compose-publish-release`                                                                                                                                    | VM agent compose release reporting           |
| `deployment-publish-job-callback.ts`       | `POST /:id/deployment-publish-jobs/:jobId/*`                                                                                                                           | VM agent deployment publish reporting        |
| `../tasks/callback.ts`                     | `POST /:projectId/tasks/:taskId/status/callback`                                                                                                                       | `server.go:notifyTaskCallback()`             |
| `../node-lifecycle.ts`                     | `POST /api/nodes/:id/ready`, `POST /api/nodes/:id/heartbeat`, `POST /api/nodes/:id/origin-ca-certificate`, `POST /api/nodes/:id/errors`, diagnostic artifact callbacks | VM agent node lifecycle/error reporting      |
| `../deploy-release-callback.ts`            | `POST /api/nodes/:id/deploy-release`, `POST /api/nodes/:id/deploy-routes`                                                                                              | VM agent deployment release fetch            |
| `../deployment-release-events-callback.ts` | `POST /api/nodes/:id/deployment-release-events`                                                                                                                        | `deploy/events.go:reportApplyEvent()`        |
| `../devcontainer-cache-callback.ts`        | `POST /api/nodes/:id/workspaces/:workspaceId/devcontainer-cache/{download-url,upload-url}`                                                                             | `cache/client.go:askForLink()`               |

`POST /api/machines/enroll`, `POST /api/machines/:nodeId/token`,
`POST /api/machines/:nodeId/lock-setup`, `POST /api/machines/:nodeId/lock` and
`POST /api/machines/:nodeId/tool-updates/:id/{start,finish}` are deliberately not callback-JWT routes: a machine calls them with its one-time join code or its
machine key, to get a callback token or to report on its lock or on an update of its owner's tools.

### Mounting Order in `index.ts`

```typescript
// Callback JWT routes — MUST be before projectsRoutes
app.route('/api/projects', deploymentIdentityTokenRoute);
app.route('/api/projects', nodeAcpHeartbeatRoute);
app.route('/api/projects', agentActivityCallbackRoute);
app.route('/api/projects', taskCallbackRoute);
app.route('/api/projects', composeImageArtifactsCallbackRoute);
app.route('/api/projects', composePublishReleaseCallbackRoute);
app.route('/api/projects', deploymentPublishJobCallbackRoute);
// Session cookie routes
app.route('/api/projects', projectsRoutes);
```

For `/api/nodes` callback routes, use the same ordering rule when the callback
router contains only callback-auth routes:

```typescript
// Callback JWT routes — MUST be before session-auth node routes
app.route('/api/nodes', deployReleaseCallbackRoute);
app.route('/api/nodes', deploymentReleaseEventsCallbackRoute);
app.route('/api/nodes', devcontainerCacheCallbackRoute);
// Session cookie routes
app.route('/api/nodes', nodesRoutes);
```

`nodeLifecycleRoutes` is the current mixed-auth exception: it contains callback
routes plus `POST /api/nodes/:id/token`, which relies on `nodesRoutes` session
auth. The existing `nodesRoutes` middleware therefore has an explicit skip for
known lifecycle callback paths. Do not add new callback endpoints by extending a
session-auth wildcard allowlist. Extract new callback-only routes instead;
allowlists are fragile and have repeatedly missed new VM-agent callback paths.

## How to Detect This Bug

When adding a new route to `acpSessionRoutes` or any subrouter under `projectsRoutes`:

1. **Ask: "Who calls this route?"** If the answer includes the VM agent, it CANNOT be inside `projectsRoutes`.
2. **Check the auth mechanism.** If the route uses `getUserId(c)`, it requires a BetterAuth session cookie. The VM agent does not have one.
3. **Test with `curl` using a Bearer token.** If the route returns 401, the middleware is leaking.

## Quick Compliance Check

Before adding any new route under `/api/projects`:

- [ ] Identified who calls this route (browser, VM agent, internal DO, or cron)
- [ ] If VM agent: route is in its own file with callback JWT auth
- [ ] If VM agent: route is mounted before `projectsRoutes` in `index.ts`
- [ ] If VM agent: route does NOT use `getUserId()`, `requireAuth()`, or `requireApproved()`
- [ ] If VM agent: route uses `extractBearerToken()` + `verifyCallbackToken()`
- [ ] If VM agent: expired callback tokens and tombstoned callback resources return designed terminal statuses, not `500`
- [ ] If VM agent: terminal callback responses are logged below error severity and covered by live-resource regression controls
