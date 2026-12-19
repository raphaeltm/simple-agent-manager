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

- [x] An Instant session whose agent fails to start tears down (or sleeps) its workspace and releases the
      container instance, with a test through the real startup-failure path
- [x] Startup-failure Instant workspaces with exact preservation intent have a bounded stopping escape (rule 47; coordinator narrowing below)
- [x] Root cause explains the intermittent escape mechanism; historical fourth ordering remains inference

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
- [x] Preserve initial startup failures through the existing scoped snapshot/sleep lifecycle before release.
- [x] Make startup stopping retries bounded; actual CF release must be observed before success.
- [x] Prove real PTY work survives startup failure, capture and wake; include callback ordering and exact identity controls.
- [x] Complete stopping handoff/outage/quarantine and CF actual-stop fencing controls.
- [x] Run local quality checks and specialist reviews, request CodeRabbit with ready PR.
- [x] Actual staging invalid-credential Instant failure, preservation, wake, single delivery and strict cleanup (2026-12-01 evidence below).
- [x] Required staging Health Check green (canonical48099844412 on84651318d; prior sharedgate fixed#3014).
- [x] Archive after all release gates: implementation PR #3039 merged; actual production deployment verified below.
- [x] Read-only production version check and D1 list of running Instant workspaces with terminal chats (2026-12-08 evidence below).

## Preflight

Classes: cross-component-change, business-logic-change. The billed resource is one Cloudflare
container per Instant node/workspace. This original Instant-only preflight was superseded by the
required fresh shared-VM verification for the Go changes, completed below. Flow:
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

Initial Instant launch explicitly sends `freshWorkspace`, identifying the initial-start callback;
it is not proof that the filesystem is empty. The implementation is being revised to persist an
exact startup-failure preservation intent and use the existing snapshot/sleep owner. A complete
filesystem checkpoint may expect a fresh harness when ACP never started. Capture and wake must
agree on this contract, while ordinary degraded/error predicates stay strict. Canonical teardown
retains exact lifecycle proof and durable stopping retries. No new cron selector or retry owner.

## Bounded cleanup and evidence (preservation candidate)

The startup callback now queues the existing snapshot/sleep lifecycle. A verified complete
filesystem checkpoint supports a fresh harness when ACP never created context. Go's real
PTY test writes and closes a terminal during the authentication-failing handshake, captures
WIP/HOME through production handlers, restores both files, and requires a fresh ready ACP ID.
Full server, targeted race and vet checks pass. Ordinary missing-context snapshots stay degraded.

Real Worker tests drive signed startup and activity callbacks in both orders, actual sleep
selection, prepare/upload/R2/complete and canonical sleep. Transient/ambiguous stop enters the
existing NodeLifecycle queue with the same snapshot generation and claim; the ordinary sweep
then issues no competing stop. Real alarm tests cover success and default residence quarantine.
Exact agent/runtime/sibling and malformed intent controls fail closed. No new deletion proof
or logical node/workspace tombstone is produced.

The existing queue defaults are1-minute first retry, exponential backoff capped1hour,24-hour
maximum residence, checked at the next due tick: quarantine within25hours plus alarm/backlog
latency after durable handoff. Defaultbatch3 adds at most6 D1 scope reads per alarm. At the
installation6-container ceiling there are6 independent one-workspace queues, without a
serial6×runtime timeout in the alarm. Runtime I/O runs outside the alarm critical path.
Pre-handoff enqueue failure budget and actual CF stop timeout/identity fencing are undergoing
final review. Until those checks pass, the candidate is not ready for deployment.
Quarantine bounds hot retries and retains checkpoint/ownership; it does not prove physical
release during a Cloudflare control-plane outage.

Startup failure callback uses existing terminal activity retry settings: default5×10s requests
plus4×1s waits=54s; transport/5xx retry, designed4xx ends delivery. Total callback outage may
require existing task reconciliation; no false release proof is recorded.

Staging baseline (2026-12-01 11:24-11:29 UTC): one new Instant using a temporary profile pinned to
synthetic invalid Codex auth reached exactly `ACP new session failed: {"code":-32000,"message":"Authentication required"}`.
Chat `2fe324e1-d326-4574-85fb-148138b07a84` failed while task `01M8RNJ8KF0XJ2Y49336H9AJB4`
remained in_progress and workspace `01M8RNJ98EPH56C7Y9NR553NBD`/node `01M8RNJ92B34WB127HPFX449PJ`
remained running. Normal archive returned workspaceDeleted:true and D1 no longer found the workspace.
The test profile/credential are retained only until fixed-build verification, then must be deleted.
Initial staging inventory had0 running/stopping Instant workspaces (188deleted,2sleeping), so the
historic unrelated stopping rows were not still present and were not modified.

Final preservation validation is in progress. Prior full root suite passed41tasks; latest
full suite is running with new queue controls. Root lint23tasks passes. Final typecheck/build
will follow stable CF boundary changes. Earlier direct-disposal test results below describe
superseded candidates and do not approve current behavior.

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

## Terminal-work review and preservation revision (2026-12-01 12:22 UTC)

Codex P1 discussion4753869526 identified a real flaw in the prior disposable candidate:
agent-session history misses PTY/file/proxy work during a slow ACP handshake. Closed terminals
also leave no active-PTY signal. Prior direct-disposal/latch evidence above is historical,
not approval of the final behavior; that fast path is being removed.

The smaller status-gate fix was checked first. Existing failed-task preservation and sleep
queue/teardown exclude errored agents. Go captures WIP/HOME without ACP but marks the result
`degraded/agent-context-skipped`; ordinary sleep execution/artifact gates require `available/none`.
Instant fallback deliberately discards the recovery point and uses transcript only. Instant cold
wake accepts `restored`, whereas ordinary no-ACP restore returns `degraded` after files are applied.
Changing only idle eligibility cannot preserve and wake this workspace correctly.

The revision reuses existing sleep queue/execution/required-sleep budgets with exact durable
startup intent. Explicit fresh-harness capture/manifest mode is valid only for a complete verified
filesystem checkpoint and a matching restore that applies files and reaches a ready fresh harness.
Normal missing-context/degraded snapshots remain unchanged. A nullable snapshot intent field is
authority for one exact async preservation episode, not an informational cause label. Ordinary
new episodes/rebindings must clear it; stale identity must not grant capture or teardown.

No destructive fixed-build live test ran. Both prior staging deployments reached Cloudflare but
failed the known runner Health Check. Obsolete queued deploy46642962691 was cancelled; lease release
46644980762 succeeded and primary staging is free as of12:20UTC. Temporary invalid profile/credential
remain for one safe final run, then cleanup. Full prior-candidate root tests41/41tasks passed;
final preservation implementation and real PTY capture/wake proof remain pending.

## Final preservation candidate (2026-12-01 13:14 UTC)

All implementation reviewers now pass. The direct disposal exception, agent-session pristine
graph and runtime retirement/admission latches were removed. Signed initial-start failure
identity grants only an exact filesystem-preserving sleep episode. Intent and initial scheduling
are minted atomically; concurrent/repeated callbacks cannot reset the budget. A complete fresh
harness checkpoint restores WIP and HOME before a ready new ACP identity permits restored.

Actual startup callback -> D1/ProjectData -> real prepare/upload/R2/complete -> canonical sleep ->
actual NodeLifecycle alarm is covered by16 Worker tests. These include either callback order,
transient and ambiguous stop, hung enqueue, quarantine and late delivery, delegated task creator,
canonical wake and missing R2 data with exhausted budget (checkpoint never downgraded). Exact
ownership/reaper and SDK controls passed204 tests; post-format subset12 passed. Real SDK tests
prove resolved SIGTERM alone is insufficient, confirm !running, fence timed-out duplicates and
replacement launch, and prevent an admitted proxy from implicitly restarting released compute.
SDK callback reentrancy is tested through actual installed readiness code; ordinary crash recovery
still runs. Release-proof and implicit-start guards each demonstrated surgical RED then GREEN.

A failed queue handoff uses the existing3-attempt/15-minute sleep-episode budget and background
RPC deadline, then retains checkpoint/claim in typed quarantine and alerts Operations. The global
sweep has batch10/wall20s; six5-second enqueue outages require at least two passes before each has
one attempt (D1 overhead reduces throughput). With5-minute sweeps a single episode normally fails
at0/5/10minutes; elapsed exhaustion is evaluated when next selected, with selector/backlog and
scheduler/D1 delay added. The per-node durable queue has24-hour residence plus up to1-hour capped
next retry: quarantine within25hours plus delivery/backlog delay after successful handoff. No
physical-release guarantee is claimed during a Cloudflare outage. Existing checkpoints are retained.

Root lint23/typecheck38/build19 tasks passed before the final SDK refinement; final rechecks and
full repository suite are running. Four older SQL/mock fixtures were corrected without weakening
assertions:180/180 pass. Migration safety251FK/0violations and file-size checks pass. CI repair
PR3040 merged into main and this branch; it pins the external Compose installer fixture.

Completion-validator implementation A/B/E/F PASS, D N/A, C WARN for pending fixed-build staging,
fixture cleanup, green workflow/explicit coordinator waiver, final quality gates and production
deploy/version/read-only audit. File stays active. No final staging container has been started.

## Reopened final-capture and incarnation review (2026-12-01 13:43 UTC)

The 13:14 reviewer pass above is superseded. Fresh external review found two valid P1s:
late PTY/file/agent work could race the final snapshot, and unexpected runtime recovery
left stale startup intent suppressing ordinary cleanup. The candidate is not merge-ready.

The repair requires an explicit held mutation-fence proof from the standalone agent through
the actual Cloudflare stop boundary. Admission closes before draining HTTP and existing
terminal connections; unknown background writers prevent capture rather than losing data.
Capture failure exhausts the existing attempt/time budget into operator-visible quarantine;
startup cleanup never substitutes a transcript-only recovery point. Quarantine may retain
billed compute and is not evidence of physical release.

The canonical recovery writer now invalidates old startup authority, claim and fallback in
the same batch that rotates the physical incarnation. It retains saved objects and generation
and the original episode attempt/time budgets. Old callbacks must compare their authenticated
callback generation in the final grant CAS, so they cannot grant cleanup of a successor.
Real-writer, held-upload, existing-terminal, late-mutation and actual stop proof controls are
in progress. No fixed-build staging container has been launched.

The coordinator requires convergence with no new P1s in a fresh review by about 15:30 UTC.
If merge blockers remain, stop expansion, push the branch, leave the PR draft with an honest
handoff and record the preservation-versus-narrower-fix tradeoff as an idea.

## Convergence verification (2026-12-01 13:48 UTC)

The held mutation-fence and recovery-writer controls pass. Startup Workers:21/21; existing
recovery persistence:6/6; public authenticated Sleep after capture quarantine:PASS. The human
retry retains the exact startup grant and requires a complete fresh-harness checkpoint before
stopping. Automatic sweeps do not reset that quarantined episode. Terminal and file browsing
remain closed while the fence is held; no additional salvage or reset API was added.

The actual summary UPDATE exposed D1's expression-depth100 limit in two existing Workers
suites (five failing tests), despite native SQLite tests passing. Instrumenting the exact
synthetic UPDATE measured depth105. Joining the workspace within the existing exact grant
subquery, instead of an outer workspace EXISTS, reduces depth to81 without dropping any
identity predicate. All17 real ledger and completion-drain tests now pass with their original
assertions. Local SQL scope/parity controls:98/98; focused API proof/normal wake/fallback
suites:228/228. Temporary SQL exporter and diagnostic logging were removed.

Unexpected recovery has already ended the original physical incarnation. Revoking its grant
prevents old queued work from stopping the successor. If the chat was already sleeping, the
successor can capture and sleep normally. If it is still failed, existing policy may retain
the successor with bounded terminal runtime_changed; this patch does not widen ordinary
failed-chat sleep authority or claim that every successor is physically released.

Final full repository tests are running. Full Go server and ACP suites, targeted race tests
and vet passed before a final bounded-wait refinement; final rechecks pending. Staging and
production release gates remain unfulfilled.

## Follow-up race reopened by fresh review (2026-12-01 14:02 UTC)

Candidate29c54f27b passed all local lint/typecheck/test/build tasks, full Go server/ACP, race
and vet, and all three local reviews. Fresh Codex review then found P1 discussion4755252700:
sendChat cancels the startup intent and claim after the runtime has fenced mutations but
before snapshot completion. Its expected-intent CAS fails, leaving a healthy but fenced
runtime. This candidate is not merge-ready; no fixed-build staging container was launched.

The smallest repair must cover both the cancellation writer and the durable delivery
consumer. Retaining only the intent is insufficient: delivery currently classifies the
errored startup agent as terminal before ordinary sleep holds. An exact startup ownership
hold can reuse existing not_ready retries until normal sleeping/cold-wake delivery, with
no new queue. The real sendChat/capture barrier and eventual same-delivery tests are pending.

## Follow-up repair verified locally (2026-12-01 14:16 UTC)

The producer and consumer repair reuses the existing exact startup ownership predicate and
durable not_ready delivery retries/TTL. Cancellation keeps the live claim and budget; delayed
awake commits cannot clear it or rebind a different workspace. Current-intent CAS protects
prepare against a concurrent signed grant; ensure/rebind and generic new-episode scheduling
cannot revoke current startup authority. Genuine sleeping restore and no-snapshot awake
behavior remain valid. No Go fence-release mechanism, queue, timer, configuration or new
ProjectData policy was added.

The actual sleep claim clears sleep_after. A real barrier test caught that the shared
predicate failed to recognize this preparing state. It now recognizes the exact nonempty
preparing claim while retaining every runtime/task/agent/generation check. Delivery selects
the captured owner even if a newer stopped sibling exists; stale grants and ordinary agent
errors remain terminal.

Real signed failure → prepare/R2 uploads → held completion → delayed awake refusal → real
authenticated sendChat202 preserves grant/claim/budget → actual durable runner holds → capture
finishes → strict sleep → same accepted delivery wakes through actual recovery writers and
delivers exactly once. Producer Workers25/25, writer units133/133, consumer/ledger/drain
Workers25/25, scope SQL99/99 and normal adapter/wake103/103 pass. Independent specialists
found no remaining concrete blocker. Full repository checks are running on the frozen
repair; fresh external review, fixed-build staging, cleanup and release gates remain pending.

## Coordinator timebox handoff — 2026-12-01 14:45 UTC

**The bug is not fixed and this task remains in backlog. Do not merge draft PR #3039.**
The coordinator ended implementation after a fresh review found another wake/finalization
race. No code or test changes were made for that finding.

Proven on candidate 8e82b3ed2: asynchronous startup failure detection through the real
signed callback, terminal WIP and HOME preservation through real ACP failure/capture/restore,
and the real authenticated follow-up/capture barrier followed by exactly-once delivery after
sleep/wake. Full local validation passed: lint 23 tasks, typecheck 38, tests 41 (API 18,946
passed, 8 skipped; web 5,602 passed), build 19. These tests do not prove the remaining race safe.

Open P1: https://github.com/raphaeltm/simple-agent-manager/pull/3039#discussion_r4755807905 .
Physical container stop clears the Durable Object fence before the D1 sleep commit. An
authenticated workspace/port proxy can wake a successor during that gap; recovery rotates
its incarnation and clears the startup claim. The old finalizer lacks incarnation/claim
protection and can then mark the successor sleeping. Retaining the local stop key alone
would be incomplete: pre-admitted proxy errors, resume and interrupted-request recovery
also reach the common recovery transition. A complete preservation design needs one
finalization owner across all wake sources, plus finalization bound to the exact incarnation
and claim. No proposed repair or real proxy barrier test was implemented after the stop.

Decision idea: https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/ideas/01M8S10402PWG1EDP2WQQTB1SF .
Option A finishes durable preservation with that common authority. Option B chooses a narrower
failed-start marker/existing idle-sleep or bounded auto-stop policy, with explicit acceptance
of its preservation/timing edge cases. Neither alternative has been validated for release.
Related legacy stopping work: idea 01M8RPJB1J2G5RYP6J9VDZYZ5P.

Only the main baseline used a live test container, already archived through normal API cleanup.
No fixed-build container was started. No final staging deployment passed, no waiver was received,
and no production deployment or post-deploy production query was performed. Earlier staging
candidate deployments were red at the known bot-block Health Check or cancelled. Temporary
invalid profile, pin, configuration and credential were deleted through the normal staging API
at handoff. Final cleanup verification is recorded in the PR and coordinator report.

Final staging read-only cleanup query at 14:46 UTC returned zero for live baseline workspace,
live baseline node, fixture profile, credential, configuration and pin. Cloudflare's exact
node-named instance was `inactive`, updated at 11:29 UTC. No fixed-build container or staged
attachment was created. The ready CI run was cancelled, and review/CI subscriptions and
fallback/deadline schedules were cancelled for this handoff. The latest P1 remains open.

## Authorized continuation — 2026-12-01

Task `01M8SCTEP8G7JJH64FN84AHQEB` continues the original branch/PR at `925365406`.
The PR Shepherd trigger authorizes routine completion and selects Option A: preserve WIP/HOME.
The previous draft note above was an agent coordinator timebox, not a human retain instruction.
Fresh GitHub/active-owner reads preceded explicit predecessor PR association. Release acceptance
and archive remain pending; no waiver is inferred.

Preflight: business-logic, cross-component and security-sensitive lifecycle correction. The
billable resource is one Cloudflare container. No new external API, configuration, trust boundary,
queue, resource default or user-visible behavior is planned. The existing lifecycle mutex and
D1 admission CAS own the boundary; no additional network round trip is needed.

Independent source verification confirms P1 `4755807905`: physical stop clears the local fence,
then recovery rotates incarnation/clears claim before the delayed D1 finalizer writes sleeping.
The finalizer's existing workspace predicate omits incarnation and snapshot claim.

Writer contract inventory (independently reviewed):

- Authenticated subdomain proxy `proxyHttp`, WebSocket `fetch`, ordinary `ensureAwake`, resume,
  pre-admitted interrupted/missing-host requests, and stop/error callbacks converge at
  `beginUnexpectedRecovery` / `persistRuntimeRecovering`. Admission must atomically lose while
  the exact startup stopping claim owns that incarnation. Refusal cannot clear its snapshot.
- `wakeFromSnapshot` and live resume reconciliation use `persistRuntimeRecovered`; SDK implicit
  starts already recheck lifecycle under the same mutex. Direct `launch` only creates fresh IDs.
- Durable follow-up capability probes use the same proxy; `commitContainerWake` and the unguarded
  DO wake commit clear sleep markers only after restore. Existing capture ownership holds remain.
- Shared full/fallback sleep calls `completeSleepTeardown`. Workspace, agent, node/task/event and
  final snapshot writes must all carry captured runtime and claim authority.
- DO idle sleep uses `markRuntimeSleeping` / `persistRuntimeSleeping`; it refuses another owner's
  preparing/stopping claim. Revoked source-task compensation runs under the lifecycle mutex.
- Cancel/schedule/prepare/rebind/awake writers already preserve exact startup authority; failure,
  deferred stopping and durable handoff writers compare claim and retain original episode budgets.

Plan: add atomic stopping-owner exclusion to common recovery admission and exact finalization
CAS; test real authenticated proxy at a physical-stop/D1 barrier and other real entry points;
prove stale finalizers leave successor mirrors untouched; preserve capture and held delivery tests;
then complete full QA, independent specialists, bounded staging and all release gates.

### Continuation implementation and local proof

The common recovery node CAS now excludes exact startup stopping ownership, including the initial
claim with no retry deadline. Finalizer status and accounting mirrors compare captured node
incarnation plus snapshot claim/generation/intent; the final snapshot grant carries the same fence.
Delivery/cancel/schedule/prepare/awake ownership also recognizes the initial stopping claim. No new
queue, timer, resource default, protocol endpoint or trust boundary was added.

Independent review found a delayed cleanup hazard after admission reopened: workspace-keyed cleanup
could close successor accounting or interrupt its reused ACP identity. Instant accounting closure
now joins the owned D1 status batch. Its later cleanup does not replay generic task/node retirement,
ACP interruption or chat sleep. The existing DO idle-sleep path likewise retains Instant ACP identity;
VM retirement remains unchanged. Safe attention cleanup already rechecks D1 and canonical chat.

- [x] Inventory proxy/fetch, ordinary wake, recover/resume, queued follow-ups, cancellation, delayed
      awake/finalization and late cleanup writers; independently verify the binding P1 before editing.
- [x] Correct common recovery admission and all finalization mirrors using existing owner/CAS.
- [x] Real authenticated port proxy at physical-stop/D1 barrier: no launch/rotation, exact claim and
      artifact references retained, same accepted follow-up held then delivered once; WIP/HOME retained.
- [x] Real Workers/D1 stale finalizer and scope/phase/resume/interruption controls; successful owned
      accounting close; both delayed cleanup paths preserve successor chat/ACP/accounting.
- [x] Surgical proof: removing only recovery admission launches successor compute (1 versus0);
      removing stopping ownership terminalizes the held follow-up; removing incarnation protection
      overwrites real recovered successor; removing claim protection fails all4 takeover controls;
      restoring delayed cleanup fails both successor-mirror controls. Every mutant was restored.

Focused SDK/SQL/normal idle-wake tests51/51; startup Workers25/25; finalization contract22/22
(independent rerun22/22); targeted sleep unit44/44 pass. Full root typecheck38tasks and lint23tasks
pass. Current full root tests/build and final combined Workers recheck remain in progress.
An earlier concurrent lint/typecheck run collided in generated installer Astro output; sequential
retry passed without source edits. A full test run passed all5602web assertions but failed on an
unrelated retired-trial lazy-import teardown rejection, interrupting API completion; full retry is
running after source freeze. No failed run is represented as passing.

Independent Go/adversarial security/Cloudflare/test-engineer/constitution/doc-sync implementation
reviews pass. Fresh Go startup/preservation race tests and server/ACP vet pass; Go code is unchanged
from the predecessor's full tested candidate. Completion audit A/B/E/F PASS, D N/A, C WARN for open
live/release gates. This file remains unarchived and acceptance unchecked.

### Final QA follow-up — 18:55 UTC

The first complete continuation root run reached40/41 successful tasks and18,943 passing API
assertions, exposing two real SQLite regressions in the widened stopping ownership arm and
one obsolete generic-Instant-cleanup expectation. Initial stopping now requires a nonempty
completed snapshot generation and no retry record; any present retry record must satisfy the
existing exact queued claim/generation contract. Preparing and existing due-time semantics
remain unchanged. Fourteen additional matrix cases discriminate this:12 failures before the
correction,104/104 green after; normal snapshot predicates9/9 and real Workers producer plus
finalization47/47 pass. The cleanup expectation retains VM behavior and forbids unguarded
Instant generic cleanup; failed-task preservation26/26 passes. Final whole-root repeat pending.

Fresh Sonar analysis passed its quality gate but raised critical maintainability findings.
Small private helper extractions fix introduced complexity in startup preservation and automatic
sleep selection (91 unit and25 Workers assertions, API typecheck/lint/format pass), and Go proc
inspection/test handshake complexity; a refused-claim no-op now documents its reason. Independent
cross-review found no behavioral/security changes. Full Go server/ACP tests, targeted race and
vet pass. Three other Go complexity reports are baseline control flow, precisely disproved:
`handleCreateWorkspace` and `downloadAndExtractSessionStateTar` are byte-identical to main;
`sessionSnapshotHandlerInput` differs only by two data-field entries, removing which yields
byte-identical control flow. They do not represent introduced complexity.

Local root build19tasks, lint23tasks, format ratchet2174/2180 and file-size/migration checks pass.
The binding P1 was replied with commit/regression evidence and resolved at discussion4759171951.
Staging run46718270273 attempt1 stopped before upload on R2 state GetObject HTTP429; Cloudflare
still served old e0c3aa4d at18:47. Both queues checked; one bounded failed-job retry after cooldown
is underway, with no HealthCheck retry/waiver inference. No continuation paid fixture was created.
Existing HealthCheck human asks remain open and no applicable3039 waiver exists. Acceptance,
archive, merge and production verification remain pending.

### Fixed-build staging follow-up — 2026-12-01 20:18 UTC

Final ready-head `7fdb33b8b` passed the full CI run46721619701 and the complete local root
suite41/41tasks (API18,960 assertions,8 skipped). Fresh external review found no issues;
CodeRabbit's trusted request failed401 and ended the best-effort wait. Staging46721282194
uploaded the exact Worker and container image, then failed solely the existing runner Health
Check. Neither existing human ask has an answer or a waiver covering3039.

One actual invalid-credential Instant fixture confirmed ACP `Authentication required`, both
repository WIP and HOME marker hashes, and exactly one accepted follow-up held in `retry_wait`
with no delivery timestamp. Its first automatic capture ran after the existing15-minute terminal
task drain and failed before artifact preparation. Actual staging VM-error logs identify the
immediate cause: `startup preservation requires the isolated PID 1 runtime`. The120-second
no-progress watchdog reported that earlier error later; no callback403 or WAF failure occurred.
The original incarnation and preservation intent remained; no successor was launched. Automatic
release, restore and eventual delivery acceptance therefore remain unmet. Normal archive/delete
released the exact compute before another capture attempt; all temporary metadata and the
fixture project were removed. The deleted node tombstone retains its exact incarnation and
runtime termination proof, independently corroborated by the inactive Cloudflare instance.

A separate topology-only fixture used a supervised two-minute outer budget and completed
normal cleanup in68 seconds. It measured the baked nonroot vm-agent under privileged PID1
`init`, alongside kernel threads in Cloudflare's microVM process table. PID numbers other than
Linux's init identity are observations, not implementation constants. No arguments, environment
values or secrets were collected. The probe did not collect process flags; their meaning comes
from the [Linux proc ABI](https://www.kernel.org/doc/html/latest/filesystems/proc.html) and
[PF_KTHREAD definition](https://kernel.googlesource.com/pub/scm/linux/kernel/git/torvalds/linux.git/+/master/include/linux/sched.h).
No new namespace or trust boundary is needed; the image already runs as `USER node`.

- [x] Independently disprove an HTTP/PTY drain deadlock through real production routing, ACP
      auth failure, three closed terminals and one open terminal; targeted race repeat passes.
- [x] Demonstrate native init/kernel process inventory positives fail before correction,
      including real HTTP capture that never reaches prepare with the old inventory.
- [x] Correct only native process recognition: actual PF_KTHREAD kernel threads; exact PID1
      init with PPID0 and all four root UIDs, permitted only for a nonroot real/effective agent.
      Keep every unknown live user/root/orphan writer refusal and original self-PID1 behavior.
- [x] Re-run adversarial malformed/spoofed-init/kernel/user-worker controls and Go specialist reviews.
- [x] Verify the corrected build's actual startup preservation, held wake/delivery and WIP/HOME.
- [x] Verify the affected shared VM path on one bounded fresh VM after Instant cleanup, as
      required by the current continuation authorization; the earlier preflight note is historical.
- [x] Obtain green staging and finish release gates (supersedes historical pending state: final staging48106237885 and production48124367128 passed).

The original PR was returned to draft after the live failure. Both fixture projects and compute
have been cleaned; hosted repository deletion is an API best-effort outcome and is not independently
claimed. At this historical20:23 checkpoint no VM had been launched and live acceptance was
unchecked. The later results below supersede it; the task remains unarchived.

### Native process correction validation — 20:24 UTC

The correction scans the entire process table, accepts only the Linux PF_KTHREAD flag and
exact privileged native init identity for an actually nonroot agent, and retains refusal of
unknown live writers. Eighteen topology controls and eleven malformed identity controls pass.
The real HTTP startup/terminal/capture regression now uses the native process model and reaches
artifact preparation. A separate real production wrapper cancellation regression fails when
only the former PID1 precondition is surgically restored. These tests were observed red before
correction and green after it. Full server/ACP tests pass; focused race tests pass five times;
Go vet passes. Independent adversarial security/Cloudflare and test-engineer reviews pass with
no P1/high findings. The fixed build has not yet been deployed or accepted live. No paid fixture
is active, and both staging lease queues are free as of20:23 UTC.

### Corrected-build Instant acceptance — 2026-12-01 21:17 UTC

Corrected candidate `357eed6aa2a1723140c0e696a70fc7cb7507224d` passed full ready CI46737742612,
including required Durable Object Workers, plus E2E46737656583 and a clean fresh external review.
All local specialist reviews pass; the completion audit still requires the shared VM and release
gates. Sonar's quality gate passes. Its new eight-argument test-fixture helper finding is a true
low-risk maintainability observation: the test handle/root plus six independent kernel identity
fields are intentionally explicit for adversarial controls. Independent Go review found no
P1/high correctness or security consequence; this is not described as a false positive or a
server-side Sonar acceptance. Current CodeRabbit request46737743193 failed401 and its comment
also reports Review skipped; the best-effort wait ended without a retry loop.

The corrected Worker was verified at100%, the actual container application1745/imagef651ef8c
completed rollout100% at20:49:03, and the immutable binary contains the exact release/build date.
Authenticated desktop/mobile app smoke and API health pass. Staging46737933850 then failed solely
the shared runner Health Check. Fresh20:53 human setup/waiver reads remain open and unanswered;
no waiver naming3039 exists. No unchanged deployment retry or duplicate human ask was made.

One fresh invalid-credential Instant fixture on project01M8SNZPJ9AYM5QWA10M4035VF proves:

- Actual ACP Authentication required; both repository and HOME files written through PTY match
  SHA256 `dbdbbc10b0e24195ca984cfcca53b1af834cb72124611c8dc16d5bb2bcdc7c4a`.
- Exactly one accepted follow-up01M8SP2YRP3MEAF7PA5GTZC2TR stayed held through capture and stopping.
  Only the temporary fixture profile pin changed to an existing valid configuration reference.
- Automatic capture completed available/none with WIP and HOME generation01M8SQ4QGVGVMES6R8GT6RGATP;
  the unchanged terminal-task drain expired21:06:49 and normal cron selected it21:10:59.
- Exact Cloudflare instance051740f7312247022f727bc692a338b1cca6fb98c11548eddbef107338a6e1dd was
  independently observed inactive at21:11:23; the API reported updated21:11:18. No manual
  capture or stop produced this. Cloudflare projection timestamps are not precise event-order proof.
- Actual staging logs show initial teardown refusal21:11:07.785 and sweep awaiting confirmed
  release21:11:10.786, followed by successful durable NodeLifecycle retry21:12:17.978 with the
  unique reason Startup failure sleep retry. Enrollment time and claim were not logged; no
  invented timing precision is claimed. This verifies the bounded stopping escape.
- D1 recorded sleeping_at21:12:17.058 on original incarnation2ddb96e0-c1d3-4cc8-bcf4-e193529b7513;
  sleeping was observed at21:12:22. This field is not an exact D1 commit timestamp.
  Legitimate wake rotated to85076f1c-ec9e-4c7d-b438-87a03b68e56d and stayed running, preserving
  the snapshot. The first target-preparation deadline elapsed while booting; the same durable
  follow-up retried and was acknowledged/delivered21:13:59.980, with five delivery attempts
  comprising four preceding nondelivery attempts and one actual accepted delivery.
- Actual restored PTY reads matched both original hashes. The wake trace succeeded in38,797ms.
  Partial chat pagination was not used to infer missing assistant output or lost work.
- Normal archive/cleanup released compute21:15:38 and removed all temporary CC/profile objects.
  Independent21:16 CF/D1 reads prove exact inactive hardware, absent workspace/snapshot/agents,
  no open usage, and the retained deleted node's exact new incarnation with termination proof
  21:15:38.556. The separate cleanup backstop was cancelled before it fired.

At21:17, Instant fixture compute had been released and no VM had yet been provisioned. The fresh
project was retained for the required sequential shared VM verification; native2vCPU/4GB GCP
placement preflight passed. The current VM status below supersedes that historical checkpoint.
Shared VM validation, the unwaived deployment gate, merge and production verification remain
unchecked. This task remains unarchived.

### Current shared VM verification — 2026-12-01 21:27 UTC

One shared VM source node `01M8SQPRR331609TA0QBCC9W6Z` is active, after strict Instant cleanup.
Its heartbeat is fresh and reports the exact corrected `357eed6aa` agent (`currentAgent:true`).
The sole task submission at21:27:24 returned API400 and is under read-only diagnosis; it has not
been replayed. No second VM or Instant fixture is active. Lease-only renewal46746969262 succeeded
and expires21:49:35, with no deploy, scheduling, concurrency or resource-default change.
The source VM's hard cleanup deadline remains21:40:53; the coordinator retains foreground
monitoring and cleanup ownership. Shared VM acceptance and the unwaived Health Check remain
open. No archive, merge or task-completion claim is made.

### Shared VM admission follow-up — 2026-12-01 21:31 UTC

The21:27:24 API400 was reconciled as zero task effects. A corrected fixture-only GCP/small
request on the same preferred source node was accepted21:30:56: task `01M8SR91V2AJZ7987VM2FZC1V9`,
chat `42a0fe68-4aae-44db-9966-7c67be926a27`, workspace `01M8SR97NYXZ7F98RSS5ERGCSA` now booting.
Only source VM `01M8SQPRR331609TA0QBCC9W6Z` is active. Its exact corrected agent heartbeat
remains fresh. No global defaults changed. The coordinator retains foreground ownership and
source cleanup deadline21:40:53; shared VM acceptance remains pending. Fresh PR review/check
reads find no unresolved review threads or new human constraints. Both existing setup/waiver
asks remain open with answer null; the waiver ask does not name3039. No new ask or retrigger.

### Shared VM source preservation and strict release — 2026-12-01 21:35 UTC

The fresh GCP us-central1-a/e2-medium source ran exact corrected agent357eed6aa with a fresh
authenticated heartbeat and real assistant response. Real terminal access wrote repository and
HOME files, both verified as SHA256 aeb7b6f215a358963fa69886fd3a0b0225356475b0da9a1a9d1811f4e8b6012b.
The assistant marker spanned streamed message fragments; the ignored harness was corrected to
join only assistant strings in chronological order, independently reviewed. User/tool content
cannot satisfy this assertion. The normal session-sleep API separately checks idleness.

Ordinary sleep succeeded21:34:02. Independent actual D1 reads confirm available, undegraded
snapshot01M8SRE5FDXHTWYAESYDNAPQXR, complete HOME/WIP hashes, cleared claim/capture, ordinary
NULL startup intent and recorded sleeping_at21:33:52.954. Strict normal node deletion bound
provider instance4313115575982392492 before the request, acknowledged confirmed termination
21:34:53.791 and verified exact D1 node absence21:34:54.024. The workspace records runtime
deletion confirmation21:34:51.869. This is stronger than a terminal status or bare row absence.

No paid test compute remains at this checkpoint. The source was released before its21:40:53
hard deadline. One sequential replacement restore remains pending; lease-only renewal
46750344235 is queued. A new20-minute restore window may begin only after renewal success,
fresh checks of both queues and the bounded same-zone pool. Global defaults remain unchanged.
Shared VM acceptance is still unchecked until restored bytes and cleanup are verified.
The shared Health Check remains an unwaived merge blocker; no task archive/completion.

### Final shared VM acceptance and cleanup — 2026-12-01 21:56 UTC

Shared VM verification passes on exact agent357eed6aa. After the source was strictly released,
one queued follow-up01M8SRYACS9CEWJX9VK524DX66 initiated the sole sequential replacement.
Fresh same-zone placement checks admitted only GCP us-central1-a/e2-medium (2 CPU/4096 MB).
Replacement01M8SRYP6F5DZKC019RH3PVGSP, provider instance2533135460409180594, reported the current
binary and fresh heartbeat. Its initial missing-ready-signal wait cleared when agent_ready_at
was recorded21:46:54.928; this was not a persistent readiness blocker.

The new workspace01M8SS6FN8FKN98V8R5BAGC1M8 restored the preserved session. The actual wake
trace succeeded in49,847 ms at21:48:14.825. Direct authenticated terminal reads verified both
original WIP/HOME hashes aeb7b6f215a358963fa69886fd3a0b0225356475b0da9a1a9d1811f4e8b6012b.
The assistant reported restoration; a100-message page, restricted to assistant strings,
resolved earlier partial-page ambiguity. The ledger contains exactly one accepted follow-up,
acknowledged/delivered21:48:20.390: four prior nondelivery attempts and one actual accepted
delivery. Session activity was idle before cleanup. No duplicate prompt or provisioning.

Normal conversation stop cancelled the task21:51:13.354. Explicit strict node deletion bound
the replacement provider ID, acknowledged confirmed termination21:51:54.310 and checked D1
absence. Both own profile objects were removed. The first cleanup pass encountered only the
already-deleted source workspace's null node binding in the ignored harness; its existing
runtime-deletion marker and strict source-node acknowledgement authorized normal metadata
deletion. The idempotent retry completed with no cleanup failures21:53:03. No product changes
were needed for either harness correction.

Independent21:54:32–33 reads prove the exact Instant instance inactive with its unchanged
incarnation/termination marker, both VM nodes absent, zero project workspaces, agent sessions
and open usage, and terminal failed-Instant/cancelled-VM tasks. The Instant task intentionally
retains its verified deleted-node binding; this is not live compute. Both strict VM deletion
acknowledgements are tied to their exact provider IDs. Both cleanup backstops were cancelled
before they ran cleanup children; no paid test compute remains.

Normal project cleanup revalidated fresh release proof, acknowledged deletion and verified
GET404 at21:55:37. Hosted repository deletion remains independently unconfirmed under the
API's best-effort cleanup contract. Lease-release-only workflow46754349164 was dispatched
without another deployment. Global scheduling, concurrency and resource defaults are intact.
Additional cleanup traces include a sleep error at phase complete21:51:09.777; no cause or
user-facing failure is inferred from that trace. Restored bytes, single delivery, terminal
tasks, strict physical release and final cleanup independently passed.

Implementation and live acceptance are complete. The shared runner Health Check in actual
deployment46737933850 remains an unwaived policy-origin merge blocker. Canonical setup ask
01M86G5HPXQFHMAVENVXWPBACV and scoped waiver ask01M8R81V4Q5376Y1TCTW1AQMZ6 remain open and
unanswered; the latter does not name3039. Coordinate PR3014 owner01M84XXMBA4P3C39RR9EDKG9NV.
Release requires a green required gate after setup, or actual human wording explicitly
covering3039 and that check, then final current-head gates, authorized merge and actual
production deployment/basic smoke/read-only leak query. No production lifecycle testing,
new duplicate human ask, secret readback, gate weakening, archive or completion claim.

## 2026-12-08 continuation: repaired deploy prerequisite and sibling sweep fairness

Resumed from persisted chat and fresh Git/PR evidence after failed workspace capture;
exact filesystem recovery was not verified. PR3014 and successful staging deployment
48019819428 cleared the historical shared Health Check setup prerequisite. Current main
fe19f0607398b1f001e00ed7388456d2ff65c0cc merged cleanly onto the original branch as
c6a0c03f51a4d17a48014b215c6e67a4f635f870. Of97 original PR paths96 were byte-identical;
the sole overlap schema.ts adds main's unrelated inbox reply delivery state. Inherited
main changes mean the entire binary is not claimed equivalent to the earlier runtime.
Prior actual Instant/WIP/HOME/held-delivery/physical-release/VM evidence remains above.

New binding Codex P1 discussion_r4840700595 was independently reproduced: startup
preservation refused a retained sibling before writing the ordinary preclaim deferral,
and the legacy failed-task release deliberately refused its signed startup intent.
A full bounded sweep page of such rows retained overdue sleep_after and starved later
sessions. The correction calls the existing configurable preclaim deferral helper in
that refusal branch. It preserves signed intent, sibling runtimes, capture attempts and
episode failures; exact preparing claim guards and stopping/sleeping exclusions remain.
No candidate selection, resource, scheduling or concurrency defaults change.

The Workers regression drives authenticated activity/task failure callbacks for two
sibling-held startups (the configured full page) and a later eligible startup, then
runs the real D1-backed sweep twice. Before the fix it fails on the unchanged overdue
deadline; after the fix both blocked rows receive future deadlines without a claim or
attempt, remain byte-identical through the second sweep, and the later runtime is
actually released. Other suite tests may leave unrelated candidates in this shared D1,
so the regression asserts the intended runtime's release instead of a global second-page
row count. Full instant-startup-failure-cleanup Workers suite passes25/25; changed-file
ESLint passes. Initial standalone typecheck found stale generated dependency types from
the fresh checkout; rebuilding all12 API dependency packages and rerunning API typecheck
passed. Formatting and git diff --check also pass.
Independent read-only sibling_deferral_review returned PASS for Cloudflare/ownership,
adversarial safety, test discrimination and configurable-budget scope; no P1/high delta
findings, including after the shared-fixture assertion correction.

Current-head CI and final green leased candidate staging/basic smoke remain required.
Staging2 reservation48058842135 is confirmed at position5 with an estimated14:20UTC
turn; no lease held or deployment repeated. Existing source-only CodeRabbit request
failed401 historically; current auto review is explicitly skipped. No re-trigger loop,
merge, archive or completion claim. Production verification remains health/version and
the exact read-only leak query after actual automatic deployment, never lifecycle tests.

Follow-up quality review on5782: external Codex completed with no findings, both E2E
smoke jobs passed, and Sonar's gate passed. Inspecting its increased issue count still
found one introduced CRITICAL S3776 (AaJVscxbOocimrlwmyRu): the eligibility function
crossed cognitive complexity15->16. Deduplicated the identical preparing-claim options
into preparingDeferralOptions for both ordinary and startup deferrals. This preserves
selected claim ID/null normalization and non-preparing undefined exactly; independent
delta review returned PASS again. Current-head CI/Sonar must verify the extraction;
previous passing checks do not substitute for the new head's gates.
Post-extraction local startup Workers suite25/25, API typecheck, changed-file ESLint,
formatting and diff checks all pass. No sibling/ownership/retry behavior changed.

## Rejected sibling admission (Codex P2 r4841102294)

A second review identified a distinct writer race: the direct workspace tab-creation
route inserted a running agent_sessions row before contacting the runtime. If startup
capture already held its lifetime mutation fence, the runtime's definitive refusal left
an error row which the final capture validator correctly treated as potentially worked
sibling context. That row could not have created a harness, yet it pinned teardown.

The direct route now atomically inserts only when no cf-container startup intent exists
for that workspace (INSERT SELECT WHERE NOT EXISTS). A separate read is insufficient:
the intent may be minted during the gap. A grant committed first prevents the row, MCP
token creation and runtime request; a sibling inserted first remains genuine retained
work and is caught by the existing capture/teardown checks. The helper maps every original
inserted field explicitly, preserves normal status/defaults, and returns a designed409.
It does not reinterpret arbitrary runtime errors or delete potentially worked sessions.
Invalid retained intents conservatively block admission until normal recovery retires
them. Existing wake/recovery clears the intent atomically and reopens admission.

Producer inventory: createAgentSessionOnNode is called by this direct sibling route and
shared startSamAwareAgentSession bootstrap. Bootstrap's ensureAgentSessionRow serves
fresh Instant workspace startup and TaskRunner startup/recovery; it is not sibling-tab
admission and retains its exact lifecycle/source guards. Do not blanket-fence bootstrap
or block legitimate same-agent wake. No Go/resume path or public route shape changes.
Existing workspace/node/repository/profile authorization stays intact; all SQL values
are parameterized, and the workspace-scoped predicate matches whole-workspace capture.

New real-route Workers/D1 regression accepts an owner creation before preservation, then
pauses a second request at its actual INSERT. Authenticated failure callbacks mint the
intent and the real sweep reaches a controlled held-capture barrier before SQL resumes.
Both a fresh request and the previously admitted request return409 without new rows or
runtime calls. Releasing capture completes actual snapshot validation and compute release,
including original WIP/HOME checks. Surgical AND0 mutation of only the atomic subquery
fails this regression (201 instead of409); restored predicate passes targeted run.
Independent sibling_admission_review PASS covers ordering, ownership, auth, recovery,
configuration and the extracted helper/test. Test engineer sibling_deferral_review
implemented the regression; final full-suite/local-quality results required before push.

Sonar6aa verification: public API now reports14 open issues and no eligibility S3776,
confirming the introduced complexity finding was removed. Its E2E smoke passed; old-head
success is retained as history rather than a substitute for the next candidate's gates.
Final restored predicate: full startup Workers suite26/26, route/test ESLint, API typecheck,
formatting and diff checks PASS. Route remains411 lines (below500); tests are exempt.

### 2026-12-08 current-head CI repairs

Full CI48067341421 exposed six Amp route test failures after direct admission changed
from Drizzle insert to atomic db.run; updated only the test adapter to decode the real
parameterized SQL and preserve existing profile/MCP/no-side-effect assertions. All16
route tests pass. Production route behavior and26-test Workers evidence remain unchanged.

Main reconciliation also introduced duplicate0271 prefixes. Read-only live D1 on staging
confirmed startup intent filename applied as id305 at2026-12-01 18:53:41 UTC and inbox
delivery as id306 at2026-12-08 09:05:15 UTC. Preserve both exact filenames/SQL: renaming
would replay ADD COLUMN. Added only this exact pair to the existing migration-ordering
compatibility set, with regression rejecting a third filename. All10 ordering tests and
ordering check pass. No migration-safety exception added. Independent Cloudflare/test
review PASS; targeted lint/format/diff checks pass. Current full CI and final staging
remain required; no merge/deploy claimed.

### 2026-12-08 staging and main integration

Exact84651318d full CI48080459031 and canonical staging2 deployment48099844412
(including Health Check and workflow smoke) PASS. Live workload sign-in/health/projects API,
project overview and settings PASS; no pageerrors/HTTP5xx; finalsignout200. Screenshot
inspection found dashboard onboardingoverlay, so dashboard projectcard visibility is not
claimed from that capture; harness adjusted to dismiss onboarding for nextcandidate.
D1 noisecheck againstsam2-observability-staging2 found no significantnoise; Workers
telemetry denied403, retained as observabilitylimit. No newcompute fixtures created.

Finalmergecheck found newer main94f23ec24 conflicts while stagingwaited. Merged main
preserving allstartup capture/finalization ownership guards; conflicts only unit test
fixture schema.tasks arrays (retained) and migrationordering test. Consolidated one
exact0271 set for already-applied startupintent, nodeprovidercreate and inboxdelivery
files, rejects extra/replacement files. Independent integrationreview PASS; 42 APIunit,
10 ordering,26 startupWorkers pass; lint/format pass. Newcandidate CI/staging required.
Queued release48105349512 cancelled beforeeffect; ownlease stillactive, nextqueueowner
notified. No productionmerge/deploy/completion/archive claimed.

### Inherited chat-sleep integration expectation (2026-12-08)

CI1686 APIshard2 found one inherited Instant200 control expecting the VM
stopComputeTracking helper. Instant teardown closes compute_usage in its exactclaim
D1 finalization batch. Updated only the test to seed an open usage row and assert
ended_at plus node sleeping through the real route; retains containerstop once and
VMhelper absence, while separate VM control retains helper assertion. All18 integration
tests, lint/format and independent test/SQL review PASS. Production source unchanged
from1686, so ongoing48106237885 deployment remains source-equivalent for this test-only
repair; no costly runtime fixtures repeated. Full newheadCI remains required.

## Completion and production verification — 2026-12-08

Implementation [PR #3039](https://github.com/raphaeltm/simple-agent-manager/pull/3039)
merged at17:04:39UTC as `dd7755bf7c63cda604d7fdae334516458cdec364`. Full final
PR CI48109165418 passed; final canonical staging2 workflow48106237885 and the authenticated
browser smoke passed, and lease release48112896677 succeeded. All binding
review findings were resolved; CodeRabbit's best-effort request failed/skipped as
recorded in the PR and did not produce a pending review gate.

Actual [production deployment48124367128](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48124367128)
passed, including Cloudflare deployment and **Record successful production deployment**.
The deployed commit `c3f9de843eb76b1672871880eabea753f1f4eae5` is a verified
descendant of the implementation merge. Its full main CI48119837488 passed. Earlier
production workflows with skipped deploy jobs were not treated as releases.

At18:22UTC, Cloudflare reported API Worker deployment
`267d61ba-4ae2-4630-9ee4-511b60fedf0e`, version
`3d97484e-3ac6-4191-8a0c-5a1300862949` at100%, annotated with that commit.
Production `/health` returned healthy at18:22:20UTC. Migration
`0271_session_snapshot_startup_failure_intent.sql` was applied at18:02:01UTC.

At18:22:12UTC the production D1 read below returned **zero rows**, with
`rows_written=0`. Observed summary statuses were active, failed, sleeping and stopped;
the query includes the observed terminal statuses and additional explicit terminal
labels. `session_summaries` is an eventually consistent index of canonical
ProjectData chats, so this is a point-in-time index observation, not a lifecycle
reproduction or a guarantee about future failures. No production lifecycle test,
provisioning, restart, or credential mutation was performed.

```sql
SELECT w.id AS workspace_id, w.status AS workspace_status,
       n.runtime, n.status AS node_status,
       s.id AS chat_session_id, s.status AS chat_status,
       s.ended_at, s.agent_completed_at
FROM workspaces w
JOIN nodes n ON n.id = w.node_id
JOIN session_summaries s
  ON s.id = w.chat_session_id AND s.project_id = w.project_id
WHERE n.runtime = 'cf-container' AND w.status = 'running'
  AND s.status IN ('stopped', 'failed', 'error', 'completed', 'archived');
```

Independent final task-completion validation: **PASS** for research/checklist/diff,
acceptance/test coverage, resource discrimination and vertical slices; UI mapping
not applicable. The historical green-staging checkbox was closed against actual
passing evidence. No missing implementation or test work remained. This archival
change records completed work and changes no application behavior.
