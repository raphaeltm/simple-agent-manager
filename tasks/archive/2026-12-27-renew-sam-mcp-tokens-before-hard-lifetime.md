# Renew SAM MCP tokens before their hard lifetime

SAM task `01MAVEV77R0N29HVDES5TD332Y`, branch `sam/mcp-token-renewal-td332y`. Follow-up to PR #3307
(`tasks/archive/2026-12-27-keep-long-running-agents-sam-tools.md`).

## Problem

A SAM MCP token slides an 8-hour idle window but stops 24 hours after `createdAt`
(`apps/api/src/services/mcp-token.ts`). Nothing re-issued one for an agent session that stays awake
longer, so a long task lost every SAM tool, including the ones it needs to report or finish. Task-end
cleanup also ended only the token it recorded, not a token that replaced it.

## Research findings

- Workspace callback-token renewal is the model (`apps/api/src/services/workspace-callback-token-renewal.ts`):
  two proofs (workspace JWT + node token), node binding, refusal of Instant (`isInstantRuntimeBinding`),
  an atomic per-workspace D1 counter, and a rule-49 re-check after minting.
- A coding agent receives its MCP servers at process start (`h.mcpServers()` in NewSession/LoadSession).
  A running process keeps its token, so a renewed token needs a process restart, which must never
  happen mid-turn. The prompt admission gate (`beginPromptForDeliveryWithMessageID`) is the place to fence.
- Instant: the standalone agent and the coding agent share one container. A renew route usable from
  there would let the container extend its own access, so Instant stays "refused on the renew route,
  re-issued on wake" until #3304 (task `01MATX6BSPCNRVBAXATG69QDTB`). Idea `01MAVHBM66HWR2MZ2EZGP0MKH1`.
- Own machines: slot agents reach SAM through `internal/machine/broker.go`, which only forwards
  allow-listed paths and swaps the slot secret for the machine's node token on `callback-token/renew`.
- Production D1 (read-only, 2026-12-27): of 127 Instant agent sessions, two ran to the 24-hour stop
  (`01M13NCSHD1CQXYJ1SF3FR0FAW` 24.06 h, `01M13NB4DR7419AHT5QQDB80VG` 24.00 h, 2026-08-28, no
  recorded suspension); D1 cannot say whether they were awake throughout. None outlived ~24.1 h.
  2,439 of 9,307 VM sessions spanned more than 24 h from creation to stop.
- KV is eventually consistent: a stale read can mint a second successor; the later link overwrites
  the earlier one and the undelivered token idles out. Bounded by the workspace checks and the quota.

## Implementation checklist

- [x] Admin settings `operations.mcpTokenRenewalLeadSeconds` (default 6 h) and `operations.mcpTokenRenewalLimitPerHour` (default 60)
- [x] Migration `0283_workspace_mcp_token_renewal_rate_limits.sql` + schema; shared atomic counter `consumeWorkspaceRenewalQuota`
- [x] `renewWorkspaceMcpToken` service + `POST /api/workspaces/:id/mcp-token/renew` route
- [x] Instant refused with designed status `MCP_TOKEN_RENEWAL_UNAVAILABLE` from the stored node runtime; idea linked in code
- [x] Successor carries the verified generation (rule 34); identity re-check after minting (rule 49)
- [x] Replay of a lost answer returns the same successor (separate `mcp-renewed:` key; the old record is never rewritten, and is re-read after linking)
- [x] Chain index (`mcp-root:` + `mcp-chain:<root>:`) so revoking any token of a chain reaches every exchanged or renewed successor, however many hops
- [x] VM agent pass after each heartbeat (`workspace_mcp_token_renewal.go`), backoff, refusal latch, Instant latch
- [x] Idle-only agent restart with an admission fence held until the exit is handled; waits for harness background work (`MCP_TOKEN_RENEWAL_SETTLING_WINDOW`); never restarts sessions that cannot reload or use an auth file
- [x] Hard stops recorded once via the node error reporter: `renewed_never_idle`, `renewed_restart_unsupported`, `renewal_unavailable_lifetime_passed`, `renewal_refused_lifetime_passed`, `renewal_failed_lifetime_passed`
- [x] Own machines refused with the same designed status from the stored node class (idea 01MAW0S18AH1DVTBHE8R17RNNT); the request goes to the node control plane URL (the broker on an own machine)
- [x] Minimum age (`operations.mcpTokenRenewalMinAgeSeconds`, default 5 min) so a long lead cannot restart a session every minute
- [x] Renewal applies the same user/membership verdict as tool calls (`readMcpTokenWorkspaceAuthority`)
- [x] Only SAM's JSON error envelope is a refusal; any other 4xx body is retried
- [x] Tests: real-SQL route (Instant and own machine refused vs VM allowed, min age, two-hop and exchange+renew revocation, revoke race, suspended user, membership, stopped workspace, stale generation, foreign node, quota rollover, migration 0283 cascade), Go idle restart (fence, harness work, unsupported), renewal pass from a real heartbeat, no real-time waits
- [x] Docs: security.md, admin-settings.md, vm-agent.md, api-reference and env-reference skills
- [x] Staging: fresh rented VM with the lead shortened by setting, agent keeps calling tools after re-issue (3 renewals and idle restarts, then get_instructions OK; video in PR #3319)
- [x] Staging: Instant workspace refused with the designed status; Instant chat keeps SAM tools after sleep and wake (one INFO-level 403 per container start, tools OK after wake)

## Acceptance criteria

- A rented-VM session past the lead gets a successor, its idle agent restarts onto it, and SAM tools keep working.
- An agent is never restarted in the middle of a turn; the session host is never stopped or removed.
- A failed renewal leaves the old token in place.
- Instant is refused with the designed status, without retry loops, and its sessions keep working after sleep and wake.
- Renewal attempts are limited per workspace with an atomic counter.
- Revoking the original token also revokes its successors.
- The agent-side change reaches only nodes created after the release (rule 54).
