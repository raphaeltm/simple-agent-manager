# Resuming a deliberately stopped Instant agent session wedges it in `recovery`

## Completion — 2026-12-08

Shipped through original [PR #3065](https://github.com/raphaeltm/simple-agent-manager/pull/3065),
merged normally at 22:36:58 UTC as `9423f06b80774fd9db0e1d324b24ebd37f0655b8`.
The original branch remains at reviewed head `0f4fb3eb0b2ed5a787069320a116faabb8537965`.

- Feature CI [48156293352](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48156293352)
  and merged-main CI [48178274939](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48178274939)
  passed. Sonar reported zero new open issues, Codex zero findings/unresolved findings;
  all five binding review threads are resolved. Independent security and final
  completion A–F audits passed without remaining implementation gaps.
- Full Go race suite passed across all packages (server 158.447s), plus 114 real
  Worker tests, 54 recovery tests, API typecheck/lint and Go vet. The authenticated
  snapshot-cancellation regression passed and failed under its surgical context revert.
- Exact-head normal staging [48160394178 attempt 2](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48160394178/attempts/2)
  passed deployment, rollouts, exact-commit check, health and smoke. Attempt 1's
  transient fake-upstream fetch failure was investigated through Cloudflare state
  and the same successful Node probe before one normal failed-job retry.
- Real Instant workspace UI: Stop200 → resume200 → prompt202 → exactly one
  `RESUMED-997828026144` response, preserving the untracked file and conversation context
  in the same workspace/node/canonical agent. Physical `agent.load_session_ok` and
  `agent_session.resumed` confirmed native ACP `01a25799-abd2-7573-9666-434456d1c155`;
  final activity was idle. No NewSession or automatic initial-prompt replay occurred.
- A fresh Hetzner cx23 (2 vCPU/4 GB) ran the exact final Go binary, reported heartbeat,
  returned authenticated system-info200 and browser200 with no page errors, and
  delivered a frame through the real API-to-Go WebSocket.
- Strict cleanup: Instant DELETE200/confirmed, workspace404/virtual-node404, chat
  stopped; VM strict DELETE200 then node404. Normal lease release
  [48168806347](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48168806347)
  passed; primary staging was free with an empty queue. Private authentication was removed.
- Own automatic production [48180516469](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48180516469)
  passed deployment, container rollout, exact-commit verification and
  `Record successful production deployment` for the merge SHA. Read-only checks at
  23:09 UTC confirmed API health200/healthy and app200; no production lifecycle test ran.

Final live [desktop](https://raw.githubusercontent.com/raphaeltm/simple-agent-manager/307ac18e7dc3130a45361ab176324c000e794ce4/screenshots/live-3065-final-instant-resumed-desktop.png)
and [mobile](https://raw.githubusercontent.com/raphaeltm/simple-agent-manager/307ac18e7dc3130a45361ab176324c000e794ce4/screenshots/live-3065-final-instant-resumed-mobile.png)
screenshots were inspected for readability, clipping and overflow. One explicit setup
clarification addressed the existing first-turn MCP discovery refusal in the same fixture;
the first browser attempt ended before Stop or continuation, then the continuity test
ran once. The existing [MCP discovery issue](../backlog/2026-11-07-codex-first-turn-misses-deferred-sam-mcp-tools.md) carries the additional reproduction.

Historical progress notes below retain the investigation; this completion evidence
supersedes their earlier pending-state notes.

## Problem

After an Instant (cf-container) chat's agent session is stopped on purpose
(`POST /api/workspaces/:id/agent-sessions/:agentSessionId/stop`), resuming it through the
chat-scoped route (`POST /api/projects/:p/sessions/:s/agent-sessions/:agentSessionId/resume`)
does not bring it back:

- The resume answers **409 `RUNTIME_RECOVERY_DEGRADED`** ("The Instant session could not restore
  its last safe checkpoint…").
- The agent session then stays in **`recovery`** ("Instant session interrupted; restoring the
  last safe checkpoint.") while the workspace is `running`. Observed for 4+ minutes.
- A follow-up prompt sent in that state is accepted (`202 queued`) but was not delivered within
  3 minutes.

Prompt delivery refuses a `stopped` agent session as a terminal target
(`resolveVmPromptDeliveryTarget`, `apps/api/src/services/vm-prompt-delivery-target.ts`), so
without a working resume the conversation cannot continue after a Stop.

Initial hypothesis (now traced below): `resumeOwnedAgentSession`
(`apps/api/src/routes/workspaces/agent-session-suspend-resume.ts`) sends every cf-container
resume whose session is not `running` through `resumeVmAgentContainer` (crash recovery from a
checkpoint). A deliberate stop leaves a live container with no checkpoint to restore. The gate is
deliberately wide and its comment says not to narrow it without re-checking the recovery
contract, so the correction must preserve the recovery contract. Routine backend completion is authorized; no human design decision is pending.

## Context

Found on staging (`sammy.party`) on 2026-12-08 while verifying PR #3065 (workspace page Stop
targets the agent session). Reproduced 3 out of 3 times on fresh Instant Codex chats in project `hono`:

- workspace `01M9AQ0NRA8GDNC2TBSMR058HC`, agent session `01M9AQ0XMHGH0WGCWHV4B7NN98`
- workspace `01M9ASDWAHZ0BFNXMPAPSDJQJ2`, agent session `01M9ASE4BDGMS5C5HCKR0F80QH` (stuck in
  `recovery`; prompt delivery `01M9AT4D7KKYMX2ACJDD2ZA665` never delivered)

In one run a later prompt did reach the agent after the session read `running` again, so the
outcome is inconsistent, not always a wedge.

Before #3065 the workspace page Stop never worked (it sent the chat id and got 404), so this path
was not reachable from the workspace page. The project chat's own resume
(`useConnectionRecovery.beginResume`) calls the same route.

## Acceptance Criteria

- [x] Resuming a deliberately stopped Instant agent session returns it to `running` without a
      degraded-recovery error, and the next prompt is delivered.
- [x] Crash recovery of a dead container still restores from its checkpoint (control).
- [x] A worker test drives the real stop route, then the real resume route, on a live Instant
      runtime fixture, and asserts the agent session is `running` and a queued prompt is
      delivered.
- [x] Staging: stop an Instant chat's agent from the workspace page, send a follow-up, and get a
      reply.

## Backend continuation research (2026-12-08)

PR #3065 remains the implementation PR. The broad API recovery predicate stays intact.
The running-runtime DO probe requires a live host; the authenticated Go Stop handler removes
that host while the container remains live. Go's legacy resume accepts only `suspended` and
creates no headless host, while the prompt endpoint requires one. Stop also removed MCP,
profile, task and interaction configuration and the persisted ACP tab. A predicate-only
change therefore cannot restore continuity.

The local correction retains continuation configuration, explicitly restores the exact ACP
session without a prompt or NewSession fallback, and commits only under the same runtime
incarnation, credential generations, owner, project, chat and inactive-agent observation.
Genuine running-but-hostless runtime failures retain checkpoint recovery. Readiness also
requires the startup-preservation ownership guards from PR #3039 after its normal merge;
that owner's startup/sweep/fairness work is not duplicated here.

Regression evidence: authenticated Go Stop/resume tests fail against the original handlers
(metadata deletion and 409), and the DO deliberate-stop test fails before the new path.
Current focused Go, ACP, route and DO tests pass. Full candidate review, real SQL route slice,
exact-head CI, leased live Instant and fresh VM validation remain outstanding.

## Backend implementation and review evidence

The live DO branch now probes an already-running physical container, authenticates the exact
workspace/agent identity, and distinguishes an intentional inactive manager record from a
missing/crashed host. It retains the broad public recovery gate and checkpoint controls. The
headless Go restore requires the original ACP identity and LoadSession; it sends no prompt,
never falls back to NewSession, and retains MCP/profile/task/interactions/tab configuration.
Stop and resume serialize physical effects under the workspace lifecycle lock.

The observation and final CAS fence the agent's status, stopped_at and suspended_at. A writer
inventory found credential attribution and label edits also update updated_at, so that timestamp
cannot identify an inactive episode. The real persistAgentCredentialAttribution writer is covered
during the handshake. Workspace/node owner, project/chat, deletion, incarnation, callback generations
and sleep/recovery claims are checked before effects and at final commit. A newer Stop wins over
a delayed live probe. Concurrent Instant resumes restore once and the queued caller re-probes the
ready host. Acknowledged restores that lose final CAS use attempt-specific conditional host retirement;
comparison and cancellation are atomic with selection, and cleanup never stops a successor runtime.
Transport-uncertain requests do not receive speculative cleanup; the request cancellation barrier
proves a disconnected Go handler rolls back rather than leaving a successful running mutation.

VM commits use the inactive-episode fence and final workspace/node identity checks. A VM's acknowledged
restore with an ambiguous final commit deliberately retains its canonical, idle manager/host on the
same existing compute. Ordinary Stop can still remove it; compensating another VM API request's
adopted host would be unsafe. No detached process or new runtime is allocated by this path.

Local evidence as of the backend continuation:

- Full API JSON report: success=true, 18,896 passed, zero failed (18,904 total incl skipped).
- 77 Workers tests pass (51 Instant,10 recovery-observation and16 VM) using real D1, DO lifecycle mutex, both real resume routes, ProjectData
  prompt queue/claim/runner and versioned delivery acceptance; second tick does not resend.
- Full Go race suites pass across all packages after replacing an obsolete source-file-location
  assertion with real handler coverage: server 73.6%, ACP 84.5%, session manager 88.9% coverage.
- Meaningful red/green controls: original handler metadata deletion/409; false missing-host recovery;
  incarnation fencing (three SQL/DO failures when removed); late Stop vs probe; overlapping resumes;
  credential attribution vs old updated_at fence; pending/wrong-context strict restore; late selection
  after Stop; terminal manager error callbacks; ownership theft; stale cleanup; HTTP cancellation;
  atomic retirement before slow cleanup and newer-selection preservation.
- Independent Go, security and Cloudflare reviews found and drove these corrections. Constitution
  and changed public API documentation pass review. Final integration reviews remain pending.

## Startup preservation integration

- [x] Inherit #3039 through a normal main merge (dd7755bf included in f6595a91f).
- [x] Reuse canonical signed startup ownership and finalization SQL before effects,
      final agent CAS and all three recovery reconciliation writes.
- [x] Assert canonical DO storage admission inside the existing lifecycle mutex.
- [x] Run canonical Go preservation admission under the workspace lifecycle lock.
- [x] Exercise held capture and retained preservation fences through real Go handlers;
      the exact manager, ACP identity and host map remain unchanged, with zero restores.
- [x] Preserve an unfenced success control with no initial prompt.
- [x] Validate real D1 startup ownership, all-three-write CAS and attempt cleanup controls.
- [x] Complete current-head code/test CI and leased live Instant and fresh VM validation.
- [x] Resolve binding review proof, validate completion and archive after live success.
- [x] Merge normally, observe automatic production deployment and basic health, and
      confirm cleanup of owned fixtures and staging lease.

The 20 new Workers tests plus the previous 77 pass (97/97). Removing the ownership
SQL produced 11 meaningful failures while nine controls passed. The first combined
query exceeded D1's expression-depth limit in canonical recovery writes; flattening
its agent/workspace/node scopes into one joined EXISTS retains the exact shared
predicate and makes all 97 pass. The Go preservation guard bypass similarly changed
held refusal into successful mutation while leaving the unfenced control green;
the final focused race run passed 29 test/subtest events. API typecheck and changed
source lint pass after rebuilding inherited packages.

Final Go/test, Cloudflare, security, constitution and API documentation integration
reviews pass. The agent-origin hold remains until live verification and all remaining
release gates pass. No production lifecycle testing or archive yet.

The physical-live branch also retains canonical stale-recovery repair. The existing
persistRuntimeRecovered reconciler accepts an optional observation fence on all three atomic
batch writes; its wake-from-snapshot caller retains its prior contract. Observation can heal
running/recovery labels after a live-host proof, while a new inactive-agent process still
requires running node/workspace authority. Real persistRuntimeRecovering fixtures (including
its incarnation/generation rotation) cover healing and newer Stop, sleep claim, callback generation
and chat rebind controls. SQL fences repeat at commit; all three writes must succeed.


## Ready candidate review follow-up

Fresh Codex review on 25210b3c6 found two additional continuation gaps:

- [x] Avoid re-entering the workspace lifecycle lock when a headless restore's host
      factory finds a stopped or missing devcontainer. Preserve manager/ACP state on
      refusal and prove cancellation does not leave the global host mutex wedged.
- [x] Carry the canonical session worktree into headless restoration and prove the
      agent/ACP cwd retains its branch context, with a default-directory control.

Both corrections are implemented and independently source-reviewed. The real host
factory now receives a validated directory without triggering generic recovery under
its caller's lock, while its ordinary WebSocket and snapshot-restore callers preserve
their existing admission. Container discovery and worktree validation use the request
context before manager mutation. Unavailable containers and invalid worktrees return
409 without changing the saved session. Canonical worktree paths propagate from D1 on
both VM and Instant paths.

Regression evidence: the original factory deadlocked on an unavailable container,
ignored request cancellation, and restored the wrong cwd or accepted an invalid worktree.
The added tests fail on those paths before the correction. API tests pass 101/101
Workers and 5/5 focused route units; typecheck and touched-file lint pass. A real ACP
LoadSession protocol assertion verifies the exact worktree cwd and original session ID.
Full server/ACP race validation passed 2,972 test/subtest events (157.879s and
80.235s). The final typed factory wiring passed 82 focused race events, followed
by the single-probe check; vet and formatting pass. Live release validation remains
required.


## Final static analysis follow-up

The 7525cd80b analysis reports four newly surfaced issues despite a passing quality gate:

- [x] Extract the repeated cancellation response into one constant.
- [x] Reduce the touched session-host factory's cognitive complexity while preserving
      its mutex, admission and session configuration behavior.
- [x] Reduce two touched restore-reservation test callbacks' complexity without
      weakening their assertions or coverage.

These are being corrected before final candidate staging validation. No issue is
accepted or suppressed.


The static-analysis cleanup preserves the factory's admission, lock and configuration
order. The factory now has complexity 11; extracted configuration helpers are at most
8, and the two test runners are 12 and 13. The existing diagnostic assertions and cases
remain intact. Focused race validation passes 285 events plus 14 identity checks; vet,
formatting and diff checks pass. Sonar reanalysis remains required on the pushed head.

## Completion audit correction

- [x] Remove the frontend workaround that converted a rejected resume into success
      solely because a D1-backed session list reported running.
- [x] Verify rejection stays observable even when that mirror changes to running,
      while successful resume and stopped-session refusal controls still pass.
- [x] Verify the existing mobile/desktop controls and refusal draft retention in Playwright.

The rendered regression failed meaningfully before removal (one failure, seven passing
controls). After correction both workspace suites pass 11/11. Resume errors propagate
to the existing composer error and draft-retention behavior; no new layout or control
is introduced. The interaction considered retaining the workaround, probing the runtime
again, and propagating the authenticated resume result; the last uses the backend's
actual readiness/authority decision without an additional competing readiness check.

Playwright passes 8/8 at 375×667 and 1280×800, including rejected resume with a
running mirror, retained draft, visible error and no prompt POST. Both refusal
screenshots were inspected: no overflow, clipping or readability issues. Rubric
(hierarchy/interaction/mobile/accessibility/consistency): 4/5/4/4/5. Web typecheck
and touched-file lint pass. Final live staging validation remains pending.

## Final candidate live Instant evidence (2026-12-08 18:55 UTC)

Normal deployment48127514414 on bcdc9b43ad389fc4ac1534e90f970fb9820ab65c passed
actual deploy, all container rollouts, health and smoke12/12 (one legitimate skip).
All code/test CI checks pass; Sonar has zero new/accepted issues and Codex reports
zero findings. The engineering hold is retained until fresh VM access, cleanup and
completion validation finish.

The real workspace UI Stop returned200 targeting canonical agent session
01M9BFQF6GGEYY4NP9H33R6KBZ. Follow-up resumed it with200, posted one prompt with202,
and produced exactly one RESUMED-b451a8cdc621 marker. The transcript contains one
follow-up user row and one initial marker; the runtime returned to idle. The agent
read the preserved untracked file and remembered its earlier INITIAL response.
Workspace01M9BFQ2BHH3DZHQHZBX4D09GT and virtual node01M9BFQ25SHFY5HPJSCF748266
remained unchanged. Authenticated runtime events record LoadSession of native ACP
01a256fc-593a-7d60-a802-dd3f292cc986 and load_session_ok with that exact identity,
followed by agent.ready and agent_session.resumed. There was one original initial
prompt event and no replacement initial prompt on either resume.

An initial browser harness closed before observing prompt acceptance; it was corrected
to await the actual prompt HTTP response and final rendered assistant marker. The
pre-retry transcript had no accepted follow-up row; the bounded repeat used the same
owned fixture. This did not require a product change or new runtime.

Desktop and mobile screenshots were inspected, with no overflow or clipping issues:
[desktop](https://raw.githubusercontent.com/raphaeltm/simple-agent-manager/sam/evidence-workspace-linked-chat-stop/screenshots/live-3065-instant-resumed-desktop.png),
[mobile](https://raw.githubusercontent.com/raphaeltm/simple-agent-manager/sam/evidence-workspace-linked-chat-stop/screenshots/live-3065-instant-resumed-mobile.png).
Cleanup returned deletionStatus=confirmed; workspace and virtual node reads both
return404, and the chat is stopped. Fresh VM verification remains pending.

Fresh VM verification completed19:01UTC: own Hetznercx23 node01M9BG6VTVDJAYFFZ3TAXPNK5C
(2vCPU,4GB; created18:56:12) reported a real heartbeat19:00:51. Authenticated
system-info returned200 with exact bcdc9b43ad389fc4ac1534e90f970fb9820ab65c agent
build and Go1.26.11. The real browser node page returned200, zero page errors, and
its authenticated control-plane→Go WebSocket opened and received a frame. No VM
workspace or agent task was created. DELETE returned200 after canonical strict
runtime termination proof, followed by node404. Normal staging release48137256805
succeeded; the next primary queue owner was notified and the cleanup backstop cancelled.

Checkpoint controls verified by final completion review: integration/instant-idle-sleep-wake.test.ts
physically stops the fake container, drives onStop(exitCode1), and executes the real
workspace resume through the container DO/snapshot lifecycle/SQLite; it asserts a
new start and awake state. Real Miniflare persistence controls and exact cold-wake
workspace/create + agent/restore protocol controls cover restored credentials and
final running state; missing checkpoints still degrade. All corresponding full CI
checks pass. No additional live crash lifecycle was needed.

Release proof:48137256805 queue/leaseSUCCESS, deploymentSKIPPED as expected for release.
No own fixture compute remains. Current-main e92 production48132363099 also passed
actual deployment and its successful-production record before merge preparation.

Final completion review passed all six checks after live verification, cleanup and
lease release. All three binding review threads are resolved. The temporary agent
engineering hold was removed after these checks completed. Merge, automatic
production deployment, production health verification and task archival remain pending.

The PR Evidence rerun still observes the original event's blocking label because
the checker intentionally unions event and current labels. This evidence-only
commit starts a fresh normal CI event after the hold was removed. It changes no
implementation or deployment artifact; the tested implementation remains bcdc9b43a.

## Binding review correction after evidence commit

Codex finding r4846254397 identified an omitted existing-runtime control: the real
startup catch writer can mark an agent `error` after uncertain remote completion.
That row must still reconcile when the scoped physical runtime reports a usable
host. The authority observation and shared final fence now admit `error`, while
inactive restoration continues to require `stopped` or `suspended`.

Independent security review required a narrower physical condition for this new
case. Only errored observations request strict readiness: `ready` and `prompting`
may heal; `idle` and `starting` return a degraded refusal under the lifecycle mutex,
without starting recovery or changing any database row. Existing callers retain
their broader liveness semantics. Ownership, startup-preservation, callback
generation, incarnation and all-three-write CAS fences remain unchanged.

The new real Workers fixture reaches the canonical bootstrap error writer, then
the real DO resume trigger. The original filter failed five meaningful cases;
removing readiness alone failed the two unready-host controls. Security delta
review now passes. All 54 existing recovery unit tests pass. All six broader Workers suites pass (114/114), as do API typecheck, touched-file
lint and diff checks. Corrected-head CI and normal staging validation remain pending.

An inherited Go version-check test failed once in docs-only CI. Its 100 focused
race repetitions and the full ACP race suite (79.884 seconds) pass locally with
no Go changes; the failure's cause remains unproven. The corrected candidate will
receive the normal CI suite again before merge.

## Binding ordinary-viewer lock-order correction

Codex r4846437724 found that an ordinary viewer could hold `sessionHostMu` while
container recovery waited for workspace lifecycle, while Stop held lifecycle and
waited for `sessionHostMu`. The old production files reproduce this deadlock in
the new real WebSocket/Stop barrier test, including both blocked stacks.

Ordinary cache-miss factories now acquire workspace lifecycle before recovery,
perform recovery outside the host mutex, then recheck admission before publishing
the host. The terminal recovery wrapper retains its lock; the factory calls the
same locked core while owning lifecycle. Snapshot restore and headless resume keep
their existing typed caller-owned lifecycle authority and do not enter ordinary
recovery. Viewer and initial-start factories carry the request context, so a
cancelled request can leave lifecycle admission during startup preservation drain.

Current manager state is reloaded before recovery and final installation, so a
newer Stop defeats a stale viewer. Typed snapshot restore retains its separate
claim authority for existing stopped, suspended or errored rows. New authenticated
restore-route tests use a real ACP subprocess and reject NewSession, proving exact
LoadSession continuation for those rows. Startup-preservation and late
attempt-scoped cleanup controls remain intact.

Focused race tests pass for the deadlock, one shared recovery across concurrent
viewers, Stop winning admission, and late cleanup preserving a successor. Snapshot
inactive-row controls pass. Independent security source review passes; Go vet and
complexity checks pass (factory 15, new helpers at most 3). The final full Go race suite passes across all packages (server 155.789 seconds),
including request-cancellation and snapshot compatibility controls. Independent
security and completion delta audits pass. Corrected-head CI, final leased staging
and fresh candidate VM verification remain pending before merge and production verification.

## Final Sonar clarity correction

The b260 analysis passed its quality gate but reported seven new issues. The
context now passes as the factory's first parameter instead of an options field;
ordinary requests retain r.Context and typed restore/legacy callers retain their
previous background behavior. Generation validation remains at the same locked
position, and extracted test assertions retain every check. Two unused test
variables were removed. The TypeScript extraction only computes existing probe
options; its original physical-container branch, await behavior, exception path
and lifecycle/commit fences remain unchanged.

Independent root and security reviews confirm behavior equivalence. All Go race
packages pass (server158.910s), plus focused/caller races and vet. Modified Go
complexities are14/13/13. All114 Workers and54 recovery units, API typecheck,
touched lint and whitespace checks pass. Official new-head Sonar reanalysis and
full CI remain required. Normal b260 staging48147893017 is still in progress; it
will finish before a sequential normal deployment of the clarity candidate. No
fixture compute has been created for either final-candidate attempt.

## Follow-up Sonar parameter and context correction

The b1a8 review completed without findings, but Sonar's passing gate still
reported two new issues. The host factory now takes seven parameters; its
creation options carry the requested worktree, preserving every caller's value
and existing empty-string default. Snapshot creation uses the accepted restore
operation's bounded context. That operation survives an HTTP disconnect; the host
does not retain the operation context. Cancellation can now reject publication
before a host is installed, while restore authority and lock order stay intact.

A regression enters the authenticated restore handler, waits at the actual host
factory boundary, cancels the registered operation, and requires the admission
refusal plus no host. It passes; reverting only the snapshot factory context
produces a host and fails the exact diagnostic assertion. Existing request
disconnect, operation deadline, inactive-row LoadSession, viewer cancellation,
worktree and host lifetime controls also pass focused races. Root and independent
security source reviews pass; vet passes. The final full Go race suite passes
across all packages (server158.447s), with whitespace checks passing. Official
new-head Sonar/CI and leased live staging remain pending. The b260 normal staging
run finished successfully; sequential b1a8 run48154488967 is in progress, with no
fixture compute created.
