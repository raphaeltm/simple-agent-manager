# Retain a sleeping conversation across a temporary credential failure

## Problem

A short control-plane outage during a VM wake can discard the saved harness resume
attempt and permanently fail the conversation. Restore completion also clears sleep
eligibility before the task handoff commits.

## Research and preflight

Cross-component, business-logic, security-sensitive and documentation change. No new
external API or dependency. Preserve exact attempt, task/source, membership, event
and expiry authority; temporary failure is not evidence that a save is invalid.

Data flow: queued event/message → `ensureSessionRecovery` → snapshot claim → TaskRunner
`handleAgentSession` → bootstrap → VM restore → `SessionHost.RestoreAgent` →
`fetchAgentKey` → authenticated agent-key callback. Completion returns via bootstrap,
snapshot completion and `transitionToInProgress`; failed attempts use `failTask` and
`failRecoveryLifecycle`. Instant uses the same host credential fetch but its own
container recovery/commit, without the VM TaskRunner handoff.

Findings to address:

- Credential fetch has no retry; selection erases the error category. The server
  degrades every failed restore and clears both live and persisted ACP identity.
- Delivery tests agent terminal status before its uncommitted-wake hold. An error
  mirror during startup can fail the event batch and revoke the wake itself.
- `completeSessionSnapshotRecoveryGeneration` clears sleep markers and resets the
  failure budget before the task commits. The restore-result callback only records
  diagnostics: its timestamp alone does not establish that it cleared those markers.
- Cleanup detaches only `waking`, while a precommit failure may be `restored`.
- Existing bounds: snapshot recovery burst cap, clean-failure decay and save expiry;
  TaskRunner restore deadline. Move success resets to the real success boundary.

Verification depth: bounded transition model and TLC for error-report/delivery,
restore/commit/failure and cancellation/supersession interleavings before implementing.
Real D1/ProjectData SQLite tests replay the schedules. TLC explored 430 distinct
states at cap 2 and 645 at cap 3 with safety, liveness and deadlock checks passing.
Old delivery ordering, early marker clearing and early budget reset each produce
the intended invariant counterexample. Model files/results will be linked in PR evidence.

Confirmed against main: real bootstrap's startup-error write makes delivery fail
the original event before the wake hold; a four-second D1 handoff write failure
after real restore completion makes the task fail because the sleep markers were
cleared. The restore-result diagnostic callback itself does not clear them.

Overlap: inspect #3340/#3354 (credential forwarding); #3374 must land first;
#3351 became #3391 (restart), agent contacted. Merge main after #3391. No migration
planned. No raw production logs or identifiers belong in this public record.

## Checklist and acceptance

- [x] Reproduce failed event delivery during credential-start failure on current main.
- [x] Model the handoff/failure orders and resolve counterexamples.
- [x] Reuse callbackretry for bounded credential retries; permanent cases stop at once.
- [x] Keep saved ACP identity on temporary restore failure; never start fresh for it.
- [x] Hold original event/message until handoff commit, including error mirrors.
- [x] Retain sleep eligibility/budget until commit; failed replacement detaches safely.
- [x] Re-wake through the real path and test burst cap plus permanent authority controls.
- [x] Drive several seconds of database failure on real SQL and prove tests red on main;
      remove each new guard separately and record the red test.
- [x] Check first starts, Instant and old-agent API compatibility. Instant's separate
      exhaustion behavior remains; coordinated owner will follow up after #3369 and this
      PR (`tasks/backlog/2026-12-29-instant-temporary-credential-wake.md`).
- [x] Document retry schedule and worst-case latency; update behavior docs.
- [x] Complete lint/typecheck/test/build and local specialist/task-completion review.
- [x] Verify normal and controlled-failure rented-VM wakes on staging2 through installer;
      clean resources immediately; upload annotated MP4.
- [ ] Finish PR/CI/CodeRabbit gates, merge and watch main CI. Never release production.
- [x] Add PR/proof note to original incident idea and leave it open; record post-release
      check for authority-revoked task failures after temporary database errors.

## References

Rules 49, 54, 58, 61, 66, 67, 81; `vm-wake-event-delivery-handoff.test.ts`;
`session-snapshot-recovery-budget.ts`; `callbackretry/retry.go`.

## Final implementation and live proof (2026-12-30)

Exact runtime candidate `6904404cb1bf32f025a709a4e077250ad4bc92f2` deployed
once through the staging2 installation service, completing at 08:12:11 UTC.
A fresh rented 2-vCPU/4-GB VM reported the expected agent content release and a
fresh heartbeat. The version remained unchanged after the test-only configuration.
Darwin ARM64 build and full vet passed on that exact commit.

Ordinary direct sleep/wake passed with local AI routing enabled: saved file
matches, one queued wake message produces one reply, task stays nonterminal,
same node, zero credential-forwarder requests. A healthy forwarding/restart
control passed before any fault was armed. The single four-second credential
HTTP503 fault then passed at 08:43:32 UTC: three refusals, followed by a forwarded
successful credential request; same VM, original file, one reply, task not failed.
Its whole command took 122 seconds including save/sleep/restore/startup; the
injected outage was four seconds. Playwright verified dashboard/projects and the
recovered reply in the real chat with zero page errors. Scratch-harness fixes
joined streamed reply fragments in returned order and selected the unique main
content element; no duplicate prompt or shipping-code change was needed.

The disposable VM alone used supported `SAM_AI_PROXY_LOCAL_ENABLED=false` for
the fault step. No shared Worker setting, certificate authority, response rewriting
or shipping fault switch was added. This is live credential-request HTTP503 proof
with a controlled loopback stand-in, not live database overload. The four-second
D1 handoff-failure/re-sleep/re-wake case is local proof on real migrated SQL.
Local AI routing enabled retry is covered by the real agent integration tests.
Instant's accepted separate long-outage exhaustion limitation remains tracked;
old agents receive only the API half until their nodes are replaced.

All test chats, four observed workspaces, the one owned VM and the disposable
project were removed immediately, confirmed at 08:45:42 UTC. Staging2 was released
at 08:46:28 UTC and handed to the next task. The protected user-owned Mac was
untouched; read-only checks confirmed fresh post-deployment heartbeats before
and after cleanup. Owner-conditional/coordinator/Mac-agent clearance preceded
the one deploy. Primary staging and production were not deployed by this task.

[Verified 29-second annotated staging recording](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB3261MA38XAT8MAP4VXNT36).
The exact downloaded Library copy was decoded and played fully at normal speed,
with every cut checked at desktop and phone width. Final independent completion
review passes A–F with no blocking implementation finding. CI and merge/main
monitoring remain explicit final workflow gates in PR #3392. The earlier green
SonarCloud job reported no analysis; it is not a Sonar pass. The final head must
receive a real pass or the repository's accepted exception and fresh gate run.
The incident idea remains open for its owner-approved post-release check.

The following sections preserve chronological pre-proof checkpoints; their
pending staging statements are superseded by this final block.

## Validation checkpoint

PR #3392. Combined candidate includes restart #3391 head cbc15d21f for one live
proof; it still waits for #3391 and #3374 to land first. The combined real-SQL wake
suite passes all 34 cases. All 14 new implementation guard mutations fail their
intended tests and are restored. Final Go and Cloudflare specialists found no
blocking defect; their extra contract, truncated-response and persisted-context
assertions are included. Lint, typecheck and build pass. Full serial unit tests,
isolated full Go server tests, live staging2 proof and task-completion review remain.

The full server suite inherited external Codex state and failed six existing
home-capture controls; clearing that override makes all six pass. Follow-up:
`tasks/backlog/2026-12-29-isolate-snapshot-test-state-roots.md`.

Credential lookup is bounded by 30 seconds total/six requests, five seconds each,
with jittered waits 1–1.5, 2–3, 4–6, 5–7.5 and 5–7.5 seconds, clipped at the total
deadline. Generic restore request/retry decisions retain an existing envelope of
up to 30 minutes from first restore admission (20-minute admission deadline plus
a final capabilities/restore pair at five minutes each), excluding control-plane
I/O and asynchronous bootstrap/finalization. No unconditional wall-clock wake
bound exists if D1/DO calls or alarm delivery are unavailable. Explicit cached
credential exhaustion stops that attempt immediately and invokes safe re-sleep.

Final local validation: 39/39 workspace test tasks pass (serial full run), lint22/22,
typecheck36/36, build18/18. Full isolated VM server passes in801.168s; full ACP passes
in167.092s. Combined startup/wake/restart race checks pass. The combined real-SQL
wake suite passes44 cases, and189 affected SQL/sleep cases pass. All28 ownership,
classification, deadline and atomicity mutations fail intended behavioral assertions.
The gateway file split preserves69/69 tokenized declarations and function bodies.
Local reviews are complete with no unresolved findings. Staging2, evidence, CI,
CodeRabbit, prerequisite merge and final workflow reconciliation remain pending.

Restart integration updated to cbc15d21f after #3374 merged. Its startup resolution
matches this candidate; differences in production files are explanatory comments.
The added wake-takeover/restart-record regression passes with the race detector
(1.546s), proving the wake turn closes its remembered first-turn record.

CI reconciliation found two older Workers fixtures that treated restore completion as
handoff completion. Checkpoint preparation returns409 until the committed handoff,
then a new real checkpoint succeeds. An explicit source restart uses the existing
named eviction-generation refusal (with its original message) to stop its recovery
and queued continuation. Later review narrowed its durable terminal intent to that
specific check; subscription refusal preserves the nonterminal conversation as
specified below. The earlier six blanket-refusal flag mutations are historical and
are not current proof. The original28 ownership/atomicity mutations remain valid.

## Actual-main integration checkpoint (2026-12-30)

Restart #3391 landed as `0a52527e8`; the actual main merge is integrated. Its
gateway/config and reference-document conflicts preserve the reviewed split and
credential section. VM-agent and API production source is byte-identical to the
previously tested candidate. Both independent merge reviewers found no blockers.

After rebuilding shared dependencies, the six-file real-SQL integration run passes
134/134 tests; schedule admission passes 7/7. Root lint22/22, typecheck36/36 and
build18/18 pass. Darwin ARM64 build, full Go vet and affected config/ACP/server
race tests pass. Prior CI passed all source checks, including SonarCloud; its
remaining failure is the required staging recording, also reflected by the
aggregate evidence gate. No production deployment has been performed.

Staging2 is reserved after the Mac overnight run. Verification will use a fresh
owned rented VM and the test-user account, preserving all other users' resources.
First verify ordinary sleep/wake directly against staging. Then configure only the
owned VM's localhost forwarder, confirm the agent build is unchanged, and exercise
one four-second credential-request HTTP 503 window. No shared database load or
shipping fault switch is used. A failed database write during handoff is proven
only by the local test on the real migrated SQL schema. Record both live flows and
cleanup; delete owned workspaces, VM and project in the same reservation. The
longer fault experiment is skipped. Final coordinator clearance after the Mac
releases staging2, live proof, CI and merge remain outstanding.

## Attempt refusal correction (2026-12-30)

Review found that a blanket authority-refused flag terminalized the stable task,
revoking unrelated later automatic wakes through their nonterminal-source guard.
A real-SQL two-subscription regression fails on the previous candidate: A is
cancelled during restore, then B cannot wake its chat. Replace that broad flag with a condition only for an explicitly restarted eviction
generation, and retain the existing exact-claim/nonterminal-task/unexpired-save
resleep CAS for other attempt refusals. All positive authority checks remain unchanged: the refused attempt stops, its VM is cleaned up
and its old prompt never runs. Genuine task cancellation, snapshot expiry and a
newer claim retain their own terminal or ownership outcomes.

The regression also asserts the original save survives, no failed task status event
is written, the trigger execution is unchanged, and B is delivered once. A signed-in
session GET and prompt POST cover human continuation. Cleanup replay, final handoff
CAS loss and eviction-generation controls now distinguish attempt outcome from the
stable conversation. The bounded model extension passes at caps2/3 (1,344/2,187 distinct states), with a blanket-terminal counterexample and reachable independent-event success plus genuine global refusals.

Main-baseline verification of the queued eviction-continuation case passes: an
explicit source restart ends its task failed and drops the stale continuation.
Keep that narrow outcome through `wakeFailureEvictionGenerationRevoked`, set only
by the typed `eviction_generation` refusal, and test durable cleanup replay. No
new continuation protocol or shared admission predicate is needed.

CodeRabbit found two additional concrete gaps: the manifest validator read only
the old gateway file after its split, and credential body-read connection errors
were permanent. The validator now reads the constants and model assignments;
its real command fails before the edit and passes after. HTTP200 connection-reset
and closed-pipe tests fail before the decode classification fix; syntax/type
errors retain immediate permanent failure. The separate final Instant exhaustion
limitation remains explicitly accepted and tracked in the existing lifecycle task.

Correction validation: final wake/eviction suites69/69 pass; the other68 affected
SQL integration cases pass. One new replay assertion initially expected the generic
rather than the specific eviction-refusal message; corrected before the final69-case
run. API lint/typecheck and root build18/18 pass. Schedule recovery19/19, Instant
runtime contract9/9 and manifest alignment for all7 agents pass. All seven new
correction mutations fail behavioral assertions, then the source is restored; the
original28 guard/atomicity checks remain separate. Both local reviewers report no
blockers. Final affected Go checks and exact-commit Darwin/vet are recorded before
push. Staging, incremental reviews, CI and merge are still pending.

## Credential-forwarding integration (2026-12-30)

Merged main's #3340 credential-forwarding change before staging. Our API and
credential-retry implementation are unchanged by this merge; the upstream local
AI route now defaults on. Twelve new real SelectAgent/RestoreAgent cases cover
Claude and Codex, two temporary credential failures followed by success, both
route settings, and HTTPS/HTTP MCP endpoint handling. Saved restores preserve
their ACP identity. All twelve fail when credential lookup is limited to one
attempt, then pass after restoring the retry guard. Local review found no blockers.
The merged six-file real-SQL suite passes137/137 and the upstream credential
contract suites pass36/36. Broader Go race and exact-commit Darwin/vet checks are
recorded before push.

The ordinary staging wake will run directly with the default local AI route.
For the single controlled four-second fault only, the disposable owned VM uses
the supported SAM_AI_PROXY_LOCAL_ENABLED=false setting alongside its loopback
credential forwarder. This deliberately uses direct AI credentials and produces
expected switched_off warnings. The throwaway chat/project/node are destroyed
in that verification turn. No shared Worker setting, certificate authority,
credential-response rewriting or shipping fault switch is added. Local tests
prove retries with the default local AI route enabled; the live fault step
proves retries with that route switched off. HTTPS MCP remains proxied; an HTTP
MCP endpoint takes its existing endpoint_not_https fallback. Final staging2
clearance and the live recording remain outstanding.
