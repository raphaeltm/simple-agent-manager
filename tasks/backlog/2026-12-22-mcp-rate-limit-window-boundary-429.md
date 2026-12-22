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

- [ ] A request admitted in window N is never refused because window N ended while the API
      awaited configuration: either pin the window after the awaits, or let `consume` count an
      elapsed window's request into the current window instead of denying it
- [ ] Regression test through the real route with a controlled clock/deferred D1 read: a request
      whose window ends during the activation read is allowed, and a task genuinely over quota is
      still refused (discriminating control)
- [ ] Consider answering `initialize`/`tools/list` without spending quota, so session startup can
      never be rate-limited away
