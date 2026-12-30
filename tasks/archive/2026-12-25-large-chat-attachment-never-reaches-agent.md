# A large file sent in a chat is accepted and shown, but never reaches the agent

## Problem

A person can attach a file of up to 50 MB to a chat message
(`ATTACHMENT_DEFAULTS.UPLOAD_MAX_BYTES`, `packages/shared/src/types/task.ts`). On staging2 a
follow-up message with one 40 MB file was accepted (202), shown in the chat as sent, and never
delivered to the agent. Nothing in the chat says so: the message looks like any other, and the
agent simply does not answer.

Sizes tried on staging2, one file per message, each sent to an idle agent:

| File size | Reached the agent                                                |
| --------- | ---------------------------------------------------------------- |
| 5 MB      | yes, delivery acknowledged on the first attempt                  |
| 10 MB     | yes, first attempt                                               |
| 20 MB     | yes, first attempt                                               |
| 30 MB     | yes, first attempt                                               |
| 40 MB     | no, in two separate chats (one watched for 281 s, one for 400 s) |

Nothing between 30 MB and 40 MB was tried, and nothing above 40 MB.

What the delivery record showed (`GET /api/projects/:projectId/sessions/:sessionId/durability`),
with the agent idle before the send:

| Time after the send | Delivery state | Attempts | Error recorded | Agent received it |
| ------------------- | -------------- | -------- | -------------- | ----------------- |
| 8 s                 | `queued`       | 0        | none           | no                |
| 21 s                | `delivering`   | 1        | none           | no                |
| 281 s               | `delivering`   | 1        | none           | no                |

The first attempt started one second after the message was accepted and never recorded an
outcome: no error, no retry time, no acceptance. About five minutes later the same delivery was
claimed again (a new attempt id, the attempt count still 1) with the same result. The first time
this was seen, the next claim came 400 seconds after the first. A small file sent four seconds
earlier in the same chat was delivered in under three seconds.

## Likely cause (not confirmed from logs)

`transferWorkspaceAttachments` (`apps/api/src/services/workspace-attachments.ts`) reads each file
whole into memory, wraps the bytes in a `Blob`, and posts them as a `FormData` body to the
workspace:

```ts
const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
body.append('files', new Blob([bytes], { type: object.contentType }), attachment.filename);
```

For a follow-up this runs inside the delivery attempt (`transferPromptAttachments`,
`apps/api/src/services/prompt-attachments.ts`, called from `VmPromptDeliveryAdapter.submit`). Two
or three copies of a 40 MB file come close to the 128 MB memory limit of a Worker isolate. An
attempt that is stopped for memory cannot record an outcome, which matches a delivery that stays
`delivering` with no error and is claimed again once its claim lapses. A transfer that only timed
out (`ATTACHMENT_TRANSFER_TIMEOUT_MS`, 60 seconds by default) would have recorded
`Attachment transfer failed` and a retry, and none was recorded.

The same function carries a task's first-message files (`workspace-ready-steps.ts`) and an
instant session's files (`instant-session.ts`). Those paths were not tested with a large file.

## Context

Found on 2026-12-25 while verifying PR #3264 (slice 4 of Inbox v2) on staging2, build
`cb8dbec92`. That PR does not change the delivery code: `workspace-attachments.ts`,
`prompt-attachments.ts`, `vm-prompt-delivery-adapter.ts` and `attachment-upload.ts` are identical
to `main`. It adds a streamed copy of each file before the message is accepted, in a different
request. So this is how delivery already behaved; it was not compared against a build of `main`
on staging.

Read the logs before changing code (rule 39): the first step is to find what stopped the attempt
(Worker logs for the delivery alarm of the chat's ProjectData object at the attempt time).

## Acceptance criteria

- [x] The cause is confirmed from logs or a reproduction, not inferred.
- [x] A file at the upload limit (50 MB) sent as a follow-up reaches the workspace, verified on
      staging with the agent reporting the file's size.
- [x] The same is verified for a task's first message and for an inbox reply.
- [x] The transfer streams the file and never holds the whole file in memory; the 50 MiB limit is preserved.
- [x] A delivery attempt that dies without an outcome is counted as an attempt, so it ends as
      `failed` after `maxAttempts` instead of being claimed again until the message expires.
- [x] When a message's files cannot be delivered, the chat says so on that message.
- [x] A test drives the real delivery entry point with a file larger than any buffer in the path
      (rule 81).

## Investigation and implementation (2026-12-29)

Preflight: cross-component, business-logic, public-surface, UI and infrastructure change.
The API upload limit remains 50 MiB; lowering it is outside this task's authorization.

Historical telemetry did not establish the exact cause of the two December 25 single-file
failures. A synthetic reproduction confirmed the memory failure mechanism **before code edits**:
the actual transfer function with the API module graph in workerd, configured with a 128 MiB
isolate limit, dies during two concurrent 30/40/50 MiB transfers. Reported allocation was
147,232,112 / 189,175,335 / 231,118,431 bytes, respectively; neither upload completed.
Single-file controls passed. This proves an unsafe memory path, not retrospective attribution
of each historical failure. The same concurrent cases pass after streaming (359/445/447 ms
locally; these are not staging throughput measurements).

The real follow-up route regression uses a synthetic 50 MiB R2 object and the production
durable runner/adapter. On baseline, the entire 52,428,800-byte source was consumed before
the HTTP upload began; after streaming, lookahead stays below 128 KiB. Merely checking HTTP
chunk size would not detect the defect: native FormData chunks an already buffered Blob.

The existing Library multipart encoder now also accepts a stream. All runtimes retain the
same multipart wire contract. The receiver now uses bounded disk staging and
atomic publication; older receivers retain their historical implementation until replacement.

Recovery invariants were modeled before accounting edits: bounded preparation claims, stale
claim rejection, one agent start per receipt, truthful terminal feedback, and crash convergence.
TLC checked a two-attempt bound: crash-only liveness (12 distinct states) and normal safety
(38 distinct states), no violations. Removing reclaim accounting produces a five-state
counterexample. Scope excludes readiness cycles and models receipt acceptance atomically;
real SQL and adapter tests cover implementation correspondence. Expanded lost-result reconciliation has the same bounded safety result.
Model source, configs, outputs, assumptions and mutation results are retained in the
[local proof archive](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB1SB93AVKW87V9FRSGRH8Y9).

Overlap coordination: #3380 upload mkdir option handling is preserved; #3392 readiness
deferrals are preserved and combined wake/handoff regression controls pass; #3365/#3369 do not change transfer.

## Implementation checklist

- [x] Reuse the existing multipart encoder for lazy source streaming and cancellation; preserve the 50 MiB limit and older-agent protocol.
- [x] Use bounded anonymous disk staging, serialized lifecycle revalidation and atomic publication in standalone and container receivers.
- [x] Count every interrupted actual file-preparation claim in its separate budget; stop exhausted definite preparation as failed, while possible-send recovery retains receipt deduplication and truthful unconfirmed feedback.
- [x] Reuse transcript delivery state and the existing chip for ordinary messages and first-prompt transfer failures; cosmetic feedback cannot poison a completed transfer.
- [x] Preserve #3392 readiness/busy holds and #3380 path operands; #3380 merged into this branch with combined upload/path race tests passing.
- [x] Add exact-payload 50 MiB production-entry regression and SQL/alarm/initial/Instant/inbox tests; prove baseline red and each new guard discriminating.
- [x] Run ten API/UI and nine receiver surgical guard removals; all compile and fail behavioral assertions, then restore.
- [x] Local visual audit at 375×667 and 1280×800, both themes, eight tests; all four Library screenshots linked in PR #3393 and reviewed without remaining visual defects.
- [x] Independent delivery and Go reviews approved after fixes; UI/doc review approved. Final completion review passes A–F, including live staging and deadlock-enabled bounded model proof; final CI remains a merge gate.
- [x] Shipping candidate root tests: all 39 tasks pass; API 21,014 pass/8 skip, web 6,250 pass. Lint 22/typecheck 36/build 18 tasks pass. Targeted Workers: 46 tests across 8 files, including actual 50 MiB and retained-history query budget. Full receiver race tests pass.
- [x] Full Go race/coverage suite passes (server82.3%, total80.1%) with external CODEX_HOME removed from the test process and an18-minute full-suite budget; root build18tasks passes. Final candidate completion review passes A–F locally; final CI/evidence gates remain in PR #3393. Darwin arm64 build and vet pass at the shipping commit.
- [x] Staging2: 50 MiB first task, follow-up, inbox reply and Instant; agent exact byte count and SHA256, measured transfer duration, fresh release heartbeat and cleanup.
- [x] Annotated staging MP4, uploaded/downloaded and verified on the final candidate.
- [x] Archived in this PR as explicitly requested after the pre-ready completion review. This records the completed implementation candidate; the live gates above passed; final CI and evidence receipt are maintained in PR #3393.

The standalone memory harness uses a newer compatibility date to load the full API graph directly in workerd; this substitution is documented in its proof README. Its timings are local and do not establish staging throughput. New completion telemetry records only file size and duration to check the unchanged 60-second timeout.

Default one-file retry bounds (available target and functioning alarms): each preparation claim starts with a 65-second lease, renewed after R2 preparation and before upload. With negligible preparation, five interrupted leases take approximately325seconds plus alarm latency; five recorded60-second transfer failures plus5/10/20/40-second backoffs take approximately400seconds including target overhead. R2 preparation and renewal add time, so neither estimate is an absolute end-to-end ceiling. The existing one-hour TTL is the outer deadline, plus alarm scheduling latency, including positive readiness/busy holds. Definite preparation expiry shows Not delivered; a possible earlier send shows Unconfirmed. Public docs describe initial startup failures separately from durable follow-up retries.

After the human-approved production release, check that no message delivery with files remains delivering without a recorded result. Agents never run Deploy Production.

## Review follow-up: truthful expiry and changed retry limits

GitHub review found that TTL can expire while the VM's acceptance response is pending.
Expiry and a reduced configured attempt cap now retain `ambiguous` for a possible earlier
submission, including unknown legacy phases; only definite preparation is labelled failed
or expired. The existing wake-failure projection is restricted to definite expiries.
The real runner/alarm regression holds acceptance across TTL and proves the broadcast,
transcript, late-result fence and absence of replay. Phase/state and reduced-cap matrices
failed on the previous implementation; three additional guard removals fail assertions.

Before the SQL edit, the TTL-extended TLC safety model passed 44 distinct states; making
expiry definite after submission violates FailureBeforeSend. Static cap and atomic-receipt
assumptions remain explicit; real SQL tests cover cap changes and legacy shapes. Source,
configs and results: [TTL proof supplement](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB1TMJVG810VWH16JPVTPCCA).
Independent delivery re-review approved this fix. Targeted Workers query-cost/preparation
checks passed (11 tests); subsequent complete root, Workers, Go and live staging checks passed as recorded below.

## Review follow-up: preparation overhead and file permissions

Renew the current preparing attempt after R2 validation/opening, immediately before upload.
The compare-and-set checks delivery state, phase and attempt identity; failure prevents the
HTTP mutation and prompt submission. A real runner/adapter test adds25seconds of R2 work
before a59-second transfer and proves that a concurrent claim cannot steal the live upload.
The unchanged 60-second timeout has measured staging headroom as recorded below.

Atomic publication preserves existing ordinary file permissions, including symlink-reference
permissions consistently across standalone and container receivers. Empty staging files
capture the default umask mode, become0600 before plaintext is written, then restore the
appropriate publication mode. Existing0600/0755 and symlink regressions failed before the
fix; real-write tests observe private staging. Independent Go and delivery re-reviews have
no remaining findings. Ten additional guard removals fail assertions and restore sources:
[review guard proof](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB1WKQQ3KS3KFS6H4EWFQD15).

The model abstracts lease eligibility rather than elapsed wall time; controlled-clock SQL
tests cover renewal. Screenshot tests use the shared artifact helper with unique project
names; the fresh eight-case mobile/desktop audit passes. Final full root, Workers and Go race suites passed after these changes and the main merge. Live staging results are recorded below.

Staging coordination: Raphaël approved leaving the registered personal Mac in place,
and its testing agents agreed after finishing their checks. This is an explicit exception
to rule27's delete-all-nodes step. Verification uses the separate standard staging test
account and one newly rented VM, proves the VM's release identity, preserves the Mac and
its chats, and checks its heartbeat read-only after deployment. Cleanup removes only the
synthetic workspace, VM and project before releasing the reservation. Required Darwin
arm64 build and vet pass; vet also exposed two existing test portability errors, fixed by
confining the Linux bind-mount test to a Linux file and using an untyped block-size fixture.
The focused Linux fixture tests and independent Go review pass.

## Review follow-up: preserve readiness and receipt recovery

The coordinator reproduced a regression in the shared attempt cap before this follow-up:
four ordinary no-file/readiness/accepted-receipt/provider-checkpoint cases pass on main but
fail on the initial candidate. Those paths now retain main's TTL-bounded retries and receipt
reconciliation. Only actual human follow-up/inbox file preparation spends a separate private
budget, persisted before R2 work, once per current claim. Recorded transfer failures and lost
file attempts both spend it. Whole-batch success resets it. A positively recorded precondition
deferral refunds only its current slot, atomically with the retry result; earlier lost slots
remain spent. Stale or repeated callbacks cannot increment, reset or refund a successor.
Exhaustion is a permanent attachment error, distinct from stale claim ownership.

The reserved inbox metadata key is stripped at acceptance by `mailbox.enqueueMessage`, at
transcript construction by `promptDeliveryToolMetadata`, and by both modern and legacy inbox
parsers. It never enters the browser/agent message metadata. An idempotent resend does not
reset the internal value. Missing/malformed counters start at zero without making the row
unreadable. There is no migration or extra request hop.

Before implementing this follow-up, bounded TLC checked separate file accounting, clean
deferrals, success reset, accepted receipts and TTL: file safety307 distinct states, no-file
safety107, and crash-only liveness8. Broken shared-budget and lost-count models fail their
intended safety/liveness assertions. Real runner tests drive readiness writers before file
failures, suspended attempts, receipt acceptance and provider checkpoint recovery. Workers
SQLite checks include the real50MiB follow-up route. Final local validation and live staging passed; the separate staging throughput measurements are recorded below.

All18 new guard removals compile and fail behavioral assertions, then restore. The
sanitized supplement includes the model, configurations, mutation script and outcomes:
[distinct file-budget proof](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB2EN13CVMZB2HW4WG50NF3X).

Publication compatibility: atomic replacement of an existing symlink replaces the link
itself with the completed regular file; it does not write through the link to its referent.
The referent remains unchanged. This behavior applies to new receivers only; older deployed
agents keep their previous receiver semantics until their node is replaced.

Failure timing has an existing provider-limit exception. An ordinary message's outer
deadline is one hour plus alarm latency. A deliberately held sleeping chat instead keeps
human messages until `max(hold.deadlineAt, hold.nextRetryAt + ttlMs)` while waiting; once
blocked, it keeps them until snapshot expiry capped at8days from applying the hold (or the
ordinary TTL when snapshot expiry is unknown). The hold is visible separately, and this PR
preserves those deadlines. The325/400-second one-file estimates begin at actual file work,
exclude precondition waits/R2 overhead, and are not an end-to-end guarantee for held chats.

## Final staging verification and completion review (2026-12-30)

Exact shipping commit `35a614dafc2dee4b4aeb501c5363918fb2e90575` was deployed to staging2
at 09:00:21 UTC. A new VM and Instant both reported expected release
`8bf4c59cb8aa874c6bc95655846601083b50fb38`. Each received synthetic file was independently
read by its agent: **52,428,800 bytes**, SHA-256
`54269c53e6e2ade0dca126b9579858ec7c1a956faf40d2e787e0bd423aface61`.
The expected digest was not supplied in agent prompts.

| Actual entry point                     | Transfer time | Verification                                       |
| -------------------------------------- | ------------: | -------------------------------------------------- |
| First task prompt, VM                  |       4.453 s | Exact size and checksum                            |
| Real Playwright composer follow-up, VM |      13.754 s | Exact size/checksum; acknowledged on first attempt |
| Inbox reply to agent question, VM      |       7.143 s | Exact size/checksum; acknowledged on first attempt |
| Instant first prompt                   |       1.114 s | Exact size and checksum                            |

The 60-second timeout requires at least 0.833 MiB/s plus protocol overhead. The slowest
observed transfer was about 3.64 MiB/s, providing 4.36× deadline headroom in this bounded run.
This does not promise throughput under arbitrary network conditions.

A controlled directory conflict for one synthetic 64 KiB attachment ended failed after five
attempts with no next retry and no subsequent agent turn. The same message displayed
Not delivered at 375 px and 1280 px; both screenshots were reviewed without clipping.
Standard staging smoke passed 12 tests, with one opt-in case skipped. One unrelated existing
GitHub-not-connected 403 appeared for the standard account; parent review confirmed it on main.
No responses were mocked or intercepted.

Rule 27's delete-all-nodes-first step was not performed: the registered Mac was retained
with Raphaël's permission. Its state and heartbeat were read-only healthy after deployment
and cleanup; no Mac records or chats were changed. The new VM and Instant both reporting
the expected release establish that the attachment checks exercised this build.

All synthetic chats, workspaces, project and runtimes were removed, with strict provider
termination proved by the retained owner-deletion audit or matched termination marker.
The test session was logged out and local cookie removed. Staging was released at 09:17:07 UTC.
Unused staged/retry uploads expire under the existing one-day R2 lifecycle because there is
no supported per-file delete endpoint; no manual bucket deletes were used.

[Reviewed 58-second annotated MP4](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB34C6X3ERW3C2HR8QYP07QT)
was uploaded, downloaded and played at normal speed at both normal and phone widths.
The generated verification block in PR #3393 records the shipping SHA and video digest.
Recorded-head Secret Scan and PR Evidence passed in
[CI run 52722232214](https://github.com/raphaeltm/simple-agent-manager/actions/runs/52722232214),
which saved the unexpired staging-record fingerprint before this documentation-only update.
[Live exact results and final model proof](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB34EK53YG7FP8VGADBS444W),
[desktop failure](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB34C8K2D1H122P94CDJ3CYB),
[mobile failure](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB34CAC3BBY99CVQZSPCBVYA).

Final completion review passes all six checks: research/checklist, checklist/diff,
criteria/tests, UI/backend, multi-resource selection and vertical slice. The finite TLC
models additionally pass with CHECK_DEADLOCK TRUE: 307 file-safety states, 107 no-file
safety states and 8 crash-only liveness states. Bounds remain MaxFiles=2/MaxGeneration=4;
temporal liveness assumes weak fairness and crash-only behavior. These are bounded models,
not an unrestricted implementation proof. Shared-budget/lost-count mutants fail.

An isolated clean merge with #3392 at `a98bcb8725b2ee59a06f21290f81e912c5e11c90`
passes build, 182 targeted unit tests, 99 Workers tests across seven files and 370 selected
Go race tests. One initial snapshot timeout fixture encountered oversized inherited Codex
state; removing that inherited override only from the test process makes the full selection
pass. No live state or test source was modified. The shipping branch was not integrated
again, preserving the recorded runtime SHA.

The API remains wire-compatible with older VM receivers, which retain their old buffering
and publication behavior until their nodes are replaced. Instant used the new standalone
receiver and passed the exact 50 MiB proof. No production deployment was run. After the
human-approved release, check that no message with files remains delivering without a result.

## Final CI follow-up: wait for the audit target before its gesture

The final documentation-only CI run passed 31 other checks, including all Workers shards,
VM checks, source tests, Sonar and evidence reuse, but failed an unchanged inbox image audit.
Local reproduction confirmed its helper pressed Shift before the SPA item response arrived,
so the gesture could precede installation of the opening scroll hold. The helper now waits
for its target to render before pressing Shift. No product code, fixture, decoded-pixel
assertion or timeout changed. Removing this wait produces two assertion failures in four
runs; restoring it passes all 20 repetitions. The full affected audit file passes all 76
cases across the four configured viewport projects. ESLint, Prettier and whitespace checks
pass, and read-only review approved this two-line test-only correction without findings.
[Sanitized reproduction and validation proof](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MB3928VNN3AE17EW8X77EA41). The verified staging video block is
unchanged; the final current-head CI and evidence-reuse checks remain required before merge.
