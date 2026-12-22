# MCP rate limiter returns a spurious 429 to a request that crosses a window boundary

## Problem

`checkMcpRateLimit` (`apps/api/src/routes/mcp/_helpers.ts`) computes `windowStart`/`resetAt`
for the 60-second window, then awaits `readStorageActivation(env.DATABASE)` (a D1 read), and
only then calls `McpRateCounter.consume` (`apps/api/src/durable-objects/mcp-rate-counter.ts`).
`consume` denies any request whose pinned window has already ended:
`if (resetAt <= now) return { allowed: false, ... }`. A request that arrives in the last few
hundred milliseconds of a minute therefore gets `429 Rate limit exceeded` even when its task has
used almost none of its quota.

Claude Code does not retry MCP startup. When the 429 lands on `initialize`, the session reports
"MCP server sam-mcp failed to start" and the agent runs the whole session without SAM's tools
(no `get_instructions`, no task status, no inbox).

## Context

Found 2026-12-22 during staging verification of PR #3188 (Claude Opus/Sonnet 5.6). Task
`01MADPVQF3JFEHDYTPHB1TNNX0` on staging (sammy.party): Claude Code 2.1.354 sent `server/discover`
(MCP `2026-07-28`) at 01:50:59.375Z, answered 200; its `initialize` fallback started at about
01:50:59.4Z, took 623 ms and was answered **429** at 01:51:00.027Z (Workers Observability request
`5eda7a2d7222d54c8d06eda3d94bc85b`). It was the task's second MCP request, far below the 120 per
window limit. The race does not depend on the Claude Code version: any client request that
straddles a minute boundary can hit it, and an extra request per session (the new
`server/discover`) only raises the odds slightly.

## Acceptance Criteria

- [x] A request admitted in window N is never refused because window N ended while the API
      awaited configuration: either pin the window after the awaits, or let `consume` count an
      elapsed window's request into the current window instead of denying it
- [x] Regression test through the real route with a controlled clock/deferred D1 read: a request
      whose window ends during the activation read is allowed, and a task genuinely over quota is
      still refused (discriminating control)
- [x] Consider answering `initialize`/`tools/list` without spending quota, so session startup can
      never be rate-limited away

## Implementation and verification

- Retain the API's caller-pinned storage ownership decision; in the DO, roll an elapsed
  window into the current aligned window using the caller's validated window duration.
- Keep clock selection and quota SQL synchronous with no intervening await. Persist the
  cleanup alarm before acknowledging admission; unavailable storage still fails closed.
- Keep initialize/tools/list authenticated and quota-limited. They perform authorization
  I/O, and tools/list can return a large catalog; an unlimited exemption would permit
  unbounded work per valid token. The boundary bug is fixed without adding an exemption.
- Real-route deferred-primary-read test: initialize and ping each failed on original
  code (429 instead of 200), then passed after the fix. Removing the quota guard separately
  made both over-quota controls fail (200 instead of 429); restored the guard.
- Workers coverage verifies old requests consume the same current quota and persist only
  a current counter and alarm. 20 Workers tests passed; 15 route/ownership tests passed.
- Request budget unchanged: limiter = 1 D1 activation read + 1 counter RPC. Startup/ping
  total = 2 D1 reads + 1 DO RPC, plus 1 token KV read and optional sliding TTL KV write.
  Counter still does one setAlarm plus synchronous local SQLite operations. Added I/O: 0.

## Post-mortem

What broke: Claude Code could lose all SAM tools for a session after initialize received 429.
Root cause: delayed requests retained an expired window and the counter interpreted expiry
as quota exhaustion (pre-history commit 8869d9fd2 added that denial).
Class: time-of-check/time-of-use race across configuration I/O and RPC.
Why missed: existing tests explicitly expected expired requests to be denied and did not
hold a real startup request across a clock boundary.
Process fix: the regression now follows rule 62's controlled-ordering requirement, with a
separate guard-deletion proof that quota enforcement remains discriminating. No standing
rule added: rule 62 already states the required test shape.

## Staging and release evidence

- Staging installation service job `d3f5800f4ce1fe76d618c8359facf51c` deployed
  `61df7e8c44505c159162b8a60d8202af4c5d049c` successfully at 2026-12-22 06:39:06 UTC.
- Browser smoke: 12 passed, 1 optional performance audit skipped. Dashboard, projects,
  settings, health, CORS and authentication navigation all passed.
- Real Claude Code session `b703dafc-d653-405a-b6e4-d4853f7eefdb` called
  `get_instructions` and `workspace_read`, then returned the startup success marker.
  Its Instant node reported the deployed required agent version
  `918f3b497b22961f8e69c57ff0900da69cc7c570`.
- Real Codex session `1f5667c5-dc06-41dc-9654-a9df26b280fa` called `get_instructions`.
  Through its authorized terminal, initialize returned 200; exactly 119 of a 130-ping burst
  were admitted and 11 were 429, in the same window, with valid Retry-After headers.
  The probe used that session's own credential in memory and printed only counts.
- Both test sessions are cleaned up before the staging slot is released. Temporary browser
  logins were signed out and server-side revocation verified. No temporary MCP KV fixture
  was created: the attempted write was refused before any change.
- Full local lint/typecheck/test/build: 87/87 tasks successful. API: 19,308 passed / 8 skipped;
  web: 5,658 passed. Source-head full CI `50992355750` passed. Final archive-commit CI,
  merge and main CI evidence are maintained in PR #3193.
- Cloudflare/security/constitution, test-engineer and task-completion reviews passed.
  GitHub Codex review found no issues. CodeRabbit explicitly skipped bot-authored review;
  its request workflow also failed to start, so the best-effort wait ended per policy.
- PR: https://github.com/raphaeltm/simple-agent-manager/pull/3193
- Posted the PR link to idea `01M78MYK5AH90P5PM6GZSN5CBV`; it remains open until production.

Production updates only through an owner-approved installation-service release. Never run
Deploy Production. After the next release carrying this merge is approved, verify health/version
and inspect MCP initialize 429s, distinguishing real quota exhaustion from boundary failures.
Only then mark the idea completed. No production stress or provisioning tests.
