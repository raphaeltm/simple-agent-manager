# Narrow workspace-token scope (API Worker)

SAM tasks `01MAV2E6ANCXZQVJ17CKXMRWG6` (implementation) and `01MAVETJ6G028DPZGDJDFQ7R55` (continuation). Small control-plane changes from an internal credential review
(items 1, 2, 4 and 5 of its section 7). API Worker only; no VM agent change.

## Problem

1. Request paths that carry a credential segment (`/ai/proxy/:wstoken/...`, `/api/bootstrap/:token`)
   were written to logs as-is.
2. `POST /api/workspaces/:id/agent-key` should answer only for the agent type of the session that asks.
3. Per-node Origin CA certificates: moved to its own PR (branch `sam/narrow-node-certificate-hostnames-fq7r55`),
   because neither staging installation creates direct-transport nodes (both run `VM_AGENT_TRANSPORT=cloudflare-tunnel`;
   every VM node since 2026-11-11 / 2026-11-16 is tunnel transport), so the change cannot be exercised there.
4. The token the Worker forwards to a node for browser traffic should carry only the claims the node
   reads, and control-plane cookies should not be forwarded to the node.

## Research findings

- Request logging: `middleware/request-logging.ts`; persisted error rows and disconnect warnings in
  `middleware/app-error-handler.ts`. Worker invocation logs are on (`invocation_logs: true` in
  `scripts/deploy/sync-wrangler-config.ts`), and Cloudflare records request URLs there, outside Worker
  code: tracked as idea `01MAV4MG7AF03YSFE9WB2BYJ7E`.
- Agent-key callers: the only VM agent caller is `fetchAgentKey` (`packages/vm-agent/internal/acp/session_host_reporting.go`),
  which sends `{agentType, agentSessionId}` since 2026-09-13 (older builds send `agentType` only).
  `persistAgentCredentialAttribution` already refused a non-null session type mismatch, but only after the
  credential was decrypted and, on the platform-proxy path, after the task's credential source was written.
  Sessions with a NULL `agent_type` legitimately pick the agent in the browser on first connect.
- Agent-session rows are inserted `running` before the agent starts (`routes/workspaces/agent-sessions.ts`,
  `services/agent-session-bootstrap.ts`).
- The Worker always reaches a node at `{nodeId}.vm.{BASE_DOMAIN}` (`getNodeBackendHostname` in
  `services/dns-core.ts`); browser `ws-*` names reach the node only as `X-Forwarded-Host`. App routes use
  Caddy ACME; tunnel, reverse-tunnel, own-machine and Instant nodes get no Origin CA certificate.
- All three Cloudflare zones (staging, staging2, production) use SSL mode `full`.
- The VM agent reads `workspace`, `sub`, `exp` and `sessionNotAfter` from the connection token
  (`packages/vm-agent/internal/auth/jwt.go`) and reads WebSocket tokens only from `?token=`.
- Sibling routes taking a caller-named agent type (`agent-credential-sync`, `agent-settings`,
  `codex-refresh`) are tracked as idea `01MAV4MTY7S13HRW4R2VE6C4KH`.

## Implementation checklist

- [x] `redactRequestPath` (`apps/api/src/lib/redact-request-path.ts`) used by request logging and the app error handler
- [x] Worker-core logger redacts compact-JWT values inside logged strings
- [x] `assertAgentKeyMatchesSessionAgentType` (`routes/workspaces/agent-key-session-binding.ts`) runs before any credential is read
- [x] Origin CA hostname change split into its own PR (not exercisable on staging)
- [x] `setNodeConnectionToken` (`routes/workspace-node-token.ts`) re-signs the forwarded token with the node-read claims, same `exp`
- [x] `stripControlPlaneCookies` drops BetterAuth and port-access cookies on non-port workspace requests
- [x] Docs: `apps/www/src/content/docs/docs/architecture/security.md` (forwarded token and credentials, log redaction)
- [ ] Staging: logged credential paths redacted, agent key for the chat's own agent, mismatch refused, browser workspace through the Worker (result recorded in PR #3308, Staging Verification Evidence and Staging video)

## Acceptance criteria

- [x] The logger receives the model-proxy path with the credential segment replaced (`tests/workers/workspace-token-reach.test.ts`)
- [x] Agent-key refuses a positive agent-type mismatch before any credential use, and old-build calls still pass (`tests/integration/agent-key-session-agent-type.test.ts`)
- [x] The node receives a token without the session claim, with unchanged `exp` and `sessionNotAfter`, and no control-plane cookie (`tests/workers/workspace-token-reach.test.ts`)
- [ ] Items 1, 2 and 5 verified on staging with an annotated recording (PR #3308; the recording must name the final head, so this file was archived before it was made)
