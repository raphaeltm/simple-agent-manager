# Instant workspace stays running after the agent fails to start

## Problem

When an Instant (cf-container) Codex session fails at agent startup (`ACP new session failed:
{"code":-32000,"message":"Authentication required"}`), the chat shows **Stopped** and the session
**Error**, but the workspace row stays `running` and its container keeps a Cloudflare container
instance. Repeating this exhausts staging's container `max_instances`: a later Instant session failed
with "Maximum number of running container instances exceeded".

## Context

Found on staging on 2026-11-08 during staging verification for task 01M6WSQF12ENN5G2FFFHXHT59N.
Three hono sessions (chat ids `8775d4e6…`, `68520af5…`, `84d0cad0…`) were started with a profile
pinned to an expired Codex account. Each failed at startup; workspaces `01M6X4MXEY9P…`,
`01M6X4W23YCB…` and `01M6X51EXJHJ…` were still `running` about an hour later. A fourth identical
session (`56eef3e8…`) did not leak, so the leak is intermittent. Four other Instant workspaces in project
`01KWHD8XS7MQ7R6KWXJYRHDVH4` were also sitting in `stopping` at the same time (possibly related).

## Acceptance Criteria

- [ ] An Instant session whose agent fails to start tears down (or sleeps) its workspace and releases the
      container instance, with a test through the real startup-failure path
- [ ] Workspaces stuck in `stopping` for Instant runtimes have a bounded escape (rule 47)
- [ ] Root cause explains why one of four identical failures did not leak

## Current-main verification (2026-12-01)

Main `6f6b51eb2`: a real Codex ACP subprocess rejects `session/new` with the incident's
`-32000 Authentication required` through the authenticated agent start endpoint. Conversation mode
reports `awaiting_followup` instead of `failed`; task mode reports `failed`. The new regression
`TestInstantStartupFailureReportsTerminalTaskThroughStartEndpoint` fails only its conversation case.
A real-SQL `cleanupTaskRun` regression independently fails with `Node retirement blocked by
unconfirmed workspace artifacts or placement claim`: direct node retirement lacks the exact
workspace-deletion authority that #2579 added to normal Instant archive cleanup.

## Research and implementation plan

- [x] Read Instant acceptance/continuation, bootstrap, asynchronous Go startup, activity failure,
      task callback, failed-work preservation, container lifecycle and strict deletion paths.
- [x] Check recent changes: #2579 fixed archive deletion; it did not wire terminal task cleanup.
- [x] Reproduce current-main defects before production-code changes (real ACP and real SQL).
- [ ] Report startup failure as terminal even in conversation mode; retain recoverable prompt errors.
- [ ] Use canonical proof-bearing Instant workspace deletion after preservation decisions.
- [ ] Make container stopping converge without relying on a later stop notification; bound retry I/O.
- [ ] Add both ordering controls, sleep preservation, owner/incarnation guards and stopping regressions.
- [ ] Run local quality checks and specialist reviews, request CodeRabbit with ready PR.
- [ ] Staging invalid-credential Instant reproduction and cleanup (green workflow or parent-relayed waiver).
- [ ] Archive this file in PR; merge only after gates; monitor production deploy.
- [ ] Read-only production version check and D1 list of running Instant workspaces with terminal chats.

## Preflight

Classes: cross-component-change, business-logic-change. The billed resource is one Cloudflare
container per Instant node/workspace. No VM is required for verification. Flow:
`continueInstantSessionLaunch` -> `startSamAwareAgentSession` -> `/agent-sessions/:id/start`
(202) -> background `SelectAgent` -> ACP `session/new` -> error activity + task completion callback.
Activity errors fail chat/agent session but do not stop compute. A sufficiently early failure
makes the launch's ACP-running transition throw and take its destroy catch; a later failure
misses that catch. This timing mechanism explains intermittent leakage; exact historical
ordering for the fourth session remains an inference until logs are available.

No new infrastructure or credential model is planned. Reuse lifecycle deletion and snapshot
preservation. Public Instant documentation will describe failed-start cleanup if behavior changes.
Staging direct D1 read initially returned Cloudflare code 10000 (authentication error);
try workload-identity/browser access before declaring a blocker. Do not file a second staging-waiver ask.
