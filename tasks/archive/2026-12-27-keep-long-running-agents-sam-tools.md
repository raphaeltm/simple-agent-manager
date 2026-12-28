# Keep a long-running agent's SAM tools working

> **Archived 2026-12-28 (weekly reconciliation):** shipped in #3307 (`1edf294e03eb`, merged
> 2026-12-27, `main` CI green), followed by #3319 and #3322. Renewal on your own Mac is still open
> in draft #3328.
>
> The two staging boxes stay open. According to the evidence in #3307, staging showed
> `mcp_token.rotated` and working tools after a rebuild, but no replayed exchange and no refusal
> log. Ordered tests cover those two. The local validation and reviewer boxes were ticked from the
> same PR description (11,751 tests passed; all six reviewers PASS or ADDRESSED).

SAM task `01MAV2F9Y8PSKFVH94FN8PYRS2`, branch `sam/keep-long-running-agents-8pyrs2`.

## Problem

An agent session's SAM MCP token has an 8-hour sliding idle window and a 24-hour hard lifetime
from `createdAt` (`apps/api/src/services/mcp-token.ts`). After a VM restart or rebuild the VM agent
exchanges each session's token for the new runtime's (`POST /api/workspaces/:id/mcp-token/rotate`).
Two improvements are planned, in two PRs:

- **PR A (this branch, control plane only):** the exchange can be repeated safely when its answer
  is lost, and token refusals and exchanges are recorded so tool loss becomes measurable.
- **PR B (same SAM task, a later branch):** re-issue a session's token through the VM agent
  before its hard lifetime ends. It also covers ending the replacement token when the task ends
  (task-end cleanup currently ends only the token it recorded).

## Research findings

- Exchange route: `apps/api/src/routes/workspaces/mcp-token-rotation.ts` →
  `services/mcp-token-rotation.ts`. Needs the current-generation workspace callback JWT and the old
  MCP token. The VM agent retries transient failures and treats other 4xx as final
  (`packages/vm-agent/internal/server/workspace_mcp_token_rotation.go`).
- KV is eventually consistent, so the exchange must not write a successor key and delete the old
  key; it writes one marker to the old key (parent agent's design, event `95b3cdc8`).
- `validateActiveWorkspaceMcpToken` (`services/mcp-token-lifecycle.ts`) deleted a token whose
  generation was retired. The old agent process can call a tool between the generation rotation
  and the exchange, which deleted the token the exchange still needed.
- Hard-lifetime expiries and refused tokens were not logged.
- Per runtime for PR A: control plane only. VM (restart/rebuild exchange) uses it directly; own
  machines reach the same route through the VM agent. Instant wakes mint fresh tokens
  (`session-restore-mcp.ts`); the slept runtime's old token is now refused but kept until its
  idle expiry instead of deleted on first use (covered in `instant-idle-sleep-wake.test.ts`). No
  VM agent change, so old agents keep working.

## Implementation checklist (PR A)

- [x] `DEFAULT_MCP_TOKEN_EXCHANGE_REPLAY_WINDOW_SECONDS` in `packages/shared` (10 minutes)
- [x] Admin setting `operations.mcpTokenExchangeReplayWindowSeconds` (60–3,600 s)
- [x] `inspectMcpToken` / `markMcpTokenSuperseded` / `mcpTokenFingerprint` in `mcp-token.ts`
- [x] `readMcpToken` logs `mcp_token.refused` with reason and a hash prefix, never the token
- [x] Exchange writes a superseded marker to the old key; a repeat with the same proofs returns the
      same replacement; a repeat after a second restart follows the replacement (bounded hops)
- [x] A marker authorizes no tool call; replay checks workspace, user, project and generation
- [x] Exchange outcomes logged: `mcp_token.rotated`, `mcp_token.rotation_replayed`,
      `mcp_token.rotation_refused`
- [x] Retired-generation tool call refuses without deleting the token
- [x] Real-SQL controlled-ordering tests (`tests/unit/routes/mcp-token-exchange-replay-real-sql.test.ts`)
- [x] Refusal-log tests (`tests/unit/services/mcp-token-sliding-window.test.ts`)
- [x] Docs: `architecture/security.md`, `guides/admin-settings.md`, `api-reference` skill
- [x] Review fixes: replay re-reads the workspace before answering; a marker whose replacement is
      not yet visible answers 503 (retryable); idle refresh never writes a TTL under KV's 60 s
      minimum; reviewer probes ported as tests, every guard proven discriminating
- [x] Local validation (lint, typecheck, tests, quality checks)
- [x] Local reviewers
- [ ] Staging: replayed exchange after a restart, and refusal logs

## Acceptance criteria

- [x] A repeated exchange whose first answer was lost returns the same token (test)
- [x] A tool call with the old token during or before the exchange is refused and does not strand
      the session (tests; both proven red against the previous behaviour)
- [x] A stale KV read on a repeat yields a working token, never a 404 (test)
- [x] Wrong-workspace and previous-generation workspace tokens are refused, with owner controls;
      refusals never contain the replacement (tests)
- [x] The window is the admin setting; after it, the repeat is refused (tests)
- [ ] Staging shows a replayed exchange succeeding and the refusal logs
