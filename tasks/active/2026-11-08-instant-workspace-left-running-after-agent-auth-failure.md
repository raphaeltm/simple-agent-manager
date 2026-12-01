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
- [ ] Startup-failure Instant workspaces with exact deletion intent have a bounded stopping escape (rule 47; coordinator narrowing below)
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
- [x] Report startup failure as terminal even in conversation mode; retain recoverable prompt errors.
- [x] Use canonical proof-bearing Instant workspace deletion after preservation decisions.
- [x] Make container stopping converge without relying on a later stop notification; bound retry I/O.
- [x] Add both ordering controls, sleep preservation, owner/incarnation guards and stopping regressions.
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

## Root cause and scope

Recoverable conversation prompt errors (#1483, `6b9d48dab`) use `awaiting_followup`.
The asynchronous `/start` failure also used ordinary `error`, so it was incorrectly classified
as recoverable. The activity callback independently failed the chat/agent session but owned no
compute teardown. If that activity arrived before the launch's ACP-running transition, the
transition threw and its catch destroyed the container; if later, launch had finished and no
catch ran. This ordering explains the observed one-in-four escape mechanism; the exact ordering
of historical session `56eef3e8…` is inference, not recovered historical trace evidence.

The older task cleanup (#1560, `56cb8ba9d`) directly retired the container's node. Strict artifact
proof gates correctly refuse this now: only canonical workspace deletion carries exact workspace,
owner, generation and runtime-incarnation authority. Recent archive repair #2579 fixed archive's
path but did not change this startup path.

Initial Instant launch now explicitly sends `freshWorkspace`. Only this authority plus a never-
prompted agent with no prior ACP context produces `agent_start_failed`. Restores, siblings, generic
VM starts and restarts retain preservation. Canonical deletion persists an explicit exact intent
before runtime I/O, so a failed physical destroy leaves a durable stopping retry instead of relying
on an eventual container onStop notification. No new cron selector or retry owner was added.

## Bounded cleanup and evidence

The new behavior handles one workspace/container per Instant node, independent of repository file
count. Immediate task cleanup retains its existing 5-second delay. Each deletion attempt makes
one container destroy RPC; the NodeLifecycle alarm dispatches it in background after durable claim,
so unreachable runtime I/O is outside the synchronous alarm. Existing defaults retry after 60s,
then 2/4/8/16/32/60 minutes (cap60m). Retry residence24h is checked at the next due tick: quarantine
by25h plus scheduling delay. This is a retry/hot-loop bound, NOT proof or a guarantee of paid compute
release during a Cloudflare control-plane outage. Stored deletion diagnostics and operator quarantine
retain the unconfirmed state. At the deployment's6-container ceiling there are6 independent node
queues, each with1 workspace: no serial6×runtime timeout within an alarm. No widened sweep/page cap.

Startup failure callback uses existing terminal activity retry settings: default5×10s attempts +
4×1s backoff =54s maximum, retrying transport/5xx only; designed4xx ends delivery. A total callback
outage can still require existing task reconciliation/preservation; no false termination proof.

Automated real trigger: authenticated Go `/start` returns202, an actual ACP subprocess rejects
`session/new` with -32000 Authentication required. Conversation/task, noflag, priorprompt/ACP,
sibling and degraded-restore controls passed; guard bypass independently reddened unsafe controls.
Real Worker signed task/activity callback order tests drive D1, ProjectData, NodeLifecycle and
strict container proof. A runtime-only destroy refusal leaves stopping with attempt1; at persisted
deadline realalarm attempt2 releases container and clears intent. No terminal rows/intents seeded.
Real-SQL cleanup regression failed against main's direct node retirement, then passed canonical deletion.

Staging baseline (2026-12-01 11:24-11:29 UTC): one new Instant using a temporary profile pinned to
synthetic invalid Codex auth reached exactly `ACP new session failed: {"code":-32000,"message":"Authentication required"}`.
Chat `2fe324e1-d326-4574-85fb-148138b07a84` failed while task `01M8RNJ8KF0XJ2Y49336H9AJB4`
remained in_progress and workspace `01M8RNJ98EPH56C7Y9NR553NBD`/node `01M8RNJ92B34WB127HPFX449PJ`
remained running. Normal archive returned workspaceDeleted:true and D1 no longer found the workspace.
The test profile/credential are retained only until fixed-build verification, then must be deleted.
Initial staging inventory had0 running/stopping Instant workspaces (188deleted,2sleeping), so the
historic unrelated stopping rows were not still present and were not modified.

Local validation so far: full typecheck38tasks and build19tasks passed. Full test first attempt had
all439web files/5602tests pass but one unrelated retired-trial asynchronous glass-module teardown
error; rerunning suite after build completed. APIWorkers3/3 and focusedrealSQL/bootstrap15/15 passed.
Go race/vet passed. Full lint initially3import-order errors, now corrected. Final results pending.

## Coordinator scope decision and review follow-up

Coordinator message `014d310b-a269-4867-91ad-4048a34c9e9a` explicitly accepted narrowing the
stopping criterion to startup-failure cleanup and exact-intent retries: no blanket legacy
recovery and no weakened data safety. Ambiguous legacy stopping without preserved data or
explicit intent is tracked as idea `01M8RPJB1J2G5RYP6J9VDZYZ5P`, linked to PR3039. Today's staging
inventory had no such rows; absence is not evidence that arbitrary legacy stopping is repaired.

External Codex review on8be997c found two further P1 preservation cases (being addressed):

- Editable error_message must not itself grant teardown authority; only trusted callback context
  may opt into the fresh-Instant exception. Public status mutation with same text must preserve.
- Sibling creation during initial asynchronous SelectAgent can invalidate empty-workspace proof;
  recheck sole untouched session and fence subsequent work admission before destructive marker.

Task-completion validator reviewed candidate8be997c: A/B/E/F PASS, D N/A, C WARN for this scope
and pending live/release gates. Archive remains deferred until fixes and fixed-build staging.

## Review fixes verified11:53 UTC

Both external P1s addressed. Cleanup now requires a callback-only option in both the preservation
exception and explicit deletion; editable persisted error text alone cannot grant it. Real owner
public-status attack went RED (container destroyed) then GREEN (preservation queued, no destroy).
The protocol code is isolated in agent-startup-failure.ts, avoiding mock coupling.

Runtime rechecks all session rows after handshake, including stopped siblings, and atomically
retires the failed host plus latches workspace admission before publishing the destructive marker.
A sibling admitted first invalidates disposal; after retirement, HTTP create/start, WebSocket
admission and attached host select/prompt entry reject work. The latch ends only at runtime removal.
Ordinary error recovery remains restartable. Barrier tests exercise real ACP rejection, sibling
HTTP creation and a held callback with attempted late admission. Bypassing sole-session and host
retirement checks independently reddened the controls. Independent lifecycle_review finalstaticPASS;
Go race server/acp/agentsessions and vet allPASS. Main startup scenario factored for readability.

All affected unit failures from the full run have been repaired: new optional wire expectations
and one logger factory mock; protocol constant no longer depends on whole-module runner mocks.
Targeted13files:11passed immediately, remaining2files34/34pass after fixture correction.
Final full pnpm test/lint/typecheck/build are running or queued on the final candidate.


## Review follow-ups: uploads and failure notifications

Codex discussions 4753715985/4753715996 identified transferred-upload loss and notification
ordering. Initial Instant transfer now uses existing `retainStaged: true`: uploaded bytes remain
under the existing R2 `temp-uploads/` lifecycle (default 1 day, configurable infra `tempUploadTtlDays`).
The normal transfer default still deletes staged bytes. Task retry retains description/path text
but does not automatically retransfer attachments; users must reattach them on Retry. No promise
of snapshot restoration or indefinite upload retention is added.

The actual accept+continue launch regression runs real attachment transfer with stateful R2 and
an external upload double, verifies uploaded bytes and surviving source bytes, and retains fresh
startup disposal authority. It failed before the retention flag was passed. Simply withholding
fresh authority is insufficient on activity-first failure: the error agent is non-resumable, so
preservation cannot hand it to sleep and strict deletion correctly refuses unpreserved bytes.

The callback now captures and authorizes notification prerequisites before cleanup, queues existing
inbox filing/deduped notification independently, and then tears down compute. It never relaxes
callback JWT/generation validation or reuses the callback identity for new runtime effects after
closure. Real Worker callback tests initially produced zero notifications for successful deletion
and pending 500; all three passed after ordering was fixed, including one real Inbox filing and
one notification per task. Full follow-up validation results are recorded by the parent.

Follow-up checks: focused API suite 35/35 passed; Workers suite 4/4 passed; API typecheck,
narrow lint and diff whitespace checks passed. The added fourth Worker case confirms that a
generic fatal startup after activity error retains unproven workspace data, so attachment-only
exclusion would not by itself guarantee compute release. Retained staging avoids that path.
