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
- [ ] A file at the upload limit (50 MB) sent as a follow-up reaches the workspace, verified on
      staging with the agent reporting the file's size.
- [ ] The same is verified for a task's first message and for an inbox reply.
- [x] The transfer does not hold the whole file in memory more than once (stream it, or lower the
      accepted size to what delivery can carry and say so at upload time).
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
deferrals remain pending and have a regression control; #3365/#3369 do not change transfer.

## Implementation checklist

- [x] Reuse the existing multipart encoder for lazy source streaming and cancellation; preserve the 50 MiB limit and older-agent protocol.
- [x] Use bounded anonymous disk staging, serialized lifecycle revalidation and atomic publication in standalone and container receivers.
- [x] Count every interrupted claim; stop exhausted preparation as failed and possible-send reconciliation as unconfirmed, preserving receipt deduplication.
- [x] Reuse transcript delivery state and the existing chip for ordinary messages and first-prompt transfer failures; cosmetic feedback cannot poison a completed transfer.
- [x] Preserve #3392 readiness/busy holds and #3380 path operands; #3380 merged into this branch with combined upload/path race tests passing.
- [x] Add exact-payload 50 MiB production-entry regression and SQL/alarm/initial/Instant/inbox tests; prove baseline red and each new guard discriminating.
- [x] Run ten API/UI and nine receiver surgical guard removals; all compile and fail behavioral assertions, then restore.
- [x] Local visual audit at 375×667 and 1280×800, both themes, eight tests; all four Library screenshots linked in PR #3393 and reviewed without remaining visual defects.
- [x] Independent delivery and Go reviews approved after fixes; UI/doc review approved. Final live completion validation remains required.
- [x] Root tests: all39 tasks pass; API20,876 pass/8skip, web6,241 pass. Typecheck36 tasks pass. Focused upload race and integrated path tests pass. Workers runtime5 files/20 tests and retained-history query-budget test pass.
- [x] Full Go race/coverage suite passes (server81.7%, total79.7%) with external CODEX_HOME removed from the test process and an18-minute full-suite budget; root build18tasks passes. Final candidate completion review passes A–F locally; final CI/review/live gates remain in PR #3393.
- [ ] Staging2: 50 MiB first task, follow-up, inbox reply and Instant; agent exact byte count and SHA256, measured transfer duration, fresh release heartbeat and cleanup.
- [ ] Annotated staging MP4, uploaded/downloaded and verified on the final candidate.
- [x] Archived in this PR as explicitly requested after the pre-ready completion review. This records the completed implementation candidate; the explicitly pending live gates above remain merge-blocking and their final evidence is maintained in PR #3393.

The standalone memory harness uses a newer compatibility date to load the full API graph directly in workerd; this substitution is documented in its proof README. Its timings are local and do not establish staging throughput. New completion telemetry records only file size and duration to check the unchanged 60-second timeout.

Default one-file retry bounds (available target and functioning alarms): five 65-second preparation leases =325seconds plus scheduling latency for lost attempts; recorded transfer deadline failures add5/10/20/40-second backoffs =approximately400seconds plus latency. Positive readiness/busy holds retain the existing one-hour TTL. A possible-send without a receipt terminalizes Unconfirmed rather than risking a second agent start. Public docs describe initial startup failures separately from durable follow-up retries.

After the human-approved production release, check that no message delivery with files remains delivering without a recorded result. Agents never run Deploy Production.
