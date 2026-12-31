# Saves of chats that ended while awake are never deleted

## Problem

A sleep save stays in R2 forever when its chat ends after waking and before sleeping again.

- The purge (`apps/api/src/scheduled/session-snapshot-purge.ts`) only selects rows with
  `sleeping_at IS NOT NULL`, and a wake clears that field.
- `deleteSessionSnapshotState` (`apps/api/src/services/session-snapshot-persistence.ts`) is called when a
  workspace is deleted, with the identity of the workspace that made the save. After a VM wake the chat
  runs in another workspace, so the row does not match and nothing is deleted.

## Context

Found on 2026-12-25 while building kept saves (PR #3284). It existed before that PR, which does not change
it. Read-only production count of rows that expired more than a day ago, still point at saved objects and
have no `sleeping_at`: 174 (147 VM, 27 Instant), all with a deleted or missing workspace, the oldest
expired on 2026-08-13. At the average save size of about 34 MiB that is about 6 GiB.

## Acceptance criteria

- [x] An expired save whose chat has no live workspace is purged, whether or not `sleeping_at` is set
- [x] A save of a chat that is awake, waking or can still wake is never purged, with a test for each
- [x] The first run handles the existing backlog within the purge's batch limit
- [x] Kept saves (`session_snapshot_kept_saves`) still protect their objects

## Implementation and safety

Classification: business-logic-change, cross-component-change, docs-sync-change,
security-sensitive-change. One additive cleanup-intent table; no VM-agent or eviction/size work.

The new storage-only path (`scheduled/finished-session-snapshot-purge.ts`) never calls
`expireSleepingConversation` or `destroyVmAgentContainer`. The sleeping purge retains those
actions. The finished path checks the same snapshot and workspace bindings used by
`loadRecoveryContext`, `claimSessionSnapshotRecovery` and Instant's
`loadRuntimeRecoveryContext` / `persistRuntimeRecovering`, with stricter terminal evidence:

- `sleeping_at` and `sleep_after` absent; sleep state absent or terminal_failed; recovery state absent, failed
  or restored; every unknown or contradictory marker is kept.
- A stopped/failed chat summary, or no project (including a deleted project); any present nonterminal summary vetoes.
- No non-deleted workspace via the chat binding, source, recovery or summary workspace.
  Missing rows are absent; stopped, sleeping, error, creating, recovery and unknown states
  are preserved. No nonterminal task via chat, recovery task or summary task.
- Expired, parseable artifact retention and no capture/progress write for the existing
  claim lease or upload URL lifetime, whichever is longer. Unfinished capture generations
  are always held for reconciliation: expiry of an upload URL does not prove a request
  already accepted has finished. Manifest-only rows contain no saved file bytes:
  `sessionSnapshotRestoreResponse` gives null HOME/WIP downloads, and the VM restore unpacks
  only nonempty download URLs. Published Git metadata can describe fetchable state, not a
  missing backup. VM wake admission requires sleeping_at and unexpired retention at
  `claimSessionSnapshotRecovery`; `loadRecoveryContext` also requires sleeping_at. Instant
  wake admission requires a non-deleted workspace at `loadRuntimeRecoveryContext` and
  `persistRuntimeRecovering`. The artifact route requires an active workspace callback.

Selection is only a hint. Claim and final DELETE repeat all eligibility predicates and compare
snapshot generation, capture generation and update timestamp. The claim does not revoke a new
capture. The final D1 batch atomically transfers completed-generation keys to
`session_snapshot_purge_objects` and deletes snapshot metadata under identical guards.
`purgeSnapshotObjectIntents` retains that durable ownership until R2 deletion succeeds or an
existing kept save accepts ownership. A crash or successor cannot erase the retry record.
Kept-save protection is checked after removal, so no new keep can be inserted
from the removed generation after that check.

Local reviewers rejected the initial catch/reinsert design: a Worker crash after DELETE would
still orphan objects. An in-row tombstone would block legal new captures, and using kept saves
as cleanup records would expose internal GC state in the product. Migration 0289 therefore
adds a small private outbox with no foreign keys, so project/user deletion cannot erase its
cleanup ownership. It drops or rewrites no existing table. Real shipped-chain tests cover clean
install and upgrade. Selection and claim use its `(retry_at,id)` index. A failed cleanup item
waits the existing claim lease so it cannot hide later work on the next tick.

PR #3392 was read before design. It moves clearing VM sleep markers from file restore into
the task's atomic handoff, which stays protected. It merged first and is included in staged integration head `e541cfc57fff6b478f41b754080944d59b1101e8`.

## Model, tests and bounds

The bounded model lives in `apps/api/tests/fixtures/finished-session-snapshot-purge/`.
One old generation, one successor, one purge, one crash/restart and one competing wake/capture/keep actor, split
at selection, claim, final D1 ownership transfer, object deletion and acknowledgement.
D1 batches are atomic; completed-generation keys are immutable; unfinished captures are excluded.
The revised TLC model completed: 150 generated, 64 distinct, zero queued, depth 9. Safety
invariants and cleanup completion pass, conditional on eventual successful R2/D1 cleanup
(weak fairness of Purge and Release). Arbitrary service outages cannot promise completion.
Removing the final safe-state guard produces a LiveSaveSurvives counterexample:
select → claim → wake → delete → object deletion. The model does not cover arbitrary unbounded
clients or prove implementation correctness. JRE 17.0.21.1; TLC release download pinned by
SHA-256 `660e7b331afbf57249801377f8352d12d953c838bf94e1dedd6b4c42bc6766c8`.

Real SQLite tests enter through `runScheduledSessionSnapshotPurge`. The original implementation
failed all 29 initial new tests. They cover both runtimes, per-guard protected/control pairs,
wake/new-save races at claim and deletion, kept objects, manifest-only captures and R2 failure
backoff. A default-bound fixture has 251 candidates per class (502 total), and drains in three
ticks, with 125 per class on each full tick. Existing sleeping-purge regression tests stay green.

The shared default batch is 250 per five-minute tick: 50 candidates/minute total, guaranteed
125/class/tick under saturation. At 10,000 candidates in each class, 80 ticks / 400 minutes,
assuming successful D1/R2 and no new arrivals. An isolated 176-row safe backlog drains in one tick
(up to five minutes waiting for a tick, plus sweep/service runtime); with saturated sleeping work
it takes two ticks (up to ten minutes waiting for ticks, plus runtime). Object cleanup has its own same-sized batch and normally drains
in the same ticks. Cleanup retries use `max(claim lease, min(intent age, cap))`, with the
existing ten-minute lease as a floor and the Admin Settings control
`sessionSnapshots.objectCleanupMaxRetryDelayMs` as the cap (one day by default). New entries
start at ten minutes; persistent failures back off roughly doubling to once daily. Unreadable
age uses the cap. Malformed entries defer by SQLite rowid even with empty/BLOB application
IDs, so a one-row batch reaches its valid control on the next five-minute tick. Safe parser
warnings name the field without printing object keys. Long-failing cleanup visibility is
tracked in idea `01MB22ACQR8AYF5KWJ67JHGKGB`. Permanently failing storage has no finite
completion promise. Per finished candidate: claim, one-row metadata read, then a two-statement
atomic ownership transfer. Cleanup uses a claim, at most one kept lookup and one R2 call for
up to three immutable completed-generation keys, followed by an acknowledgement.
The separate cleanup batch has the same size, so admission cannot outpace the drain solely
because of different configured batch sizes. No VM RPC or interactive timeout.
Selection returns only four scalar fields per candidate, not full manifests; full metadata is
returned one row at a time to construct durable cleanup. No additional deployed service.

## Production and staging evidence

Fresh read-only production counts on 2026-12-29: 174 expired rows with file keys (147 VM,
27 Instant), plus 96 manifest-only rows. Final safe eligibility selects 86 file-key rows
(64 VM, 22 Instant) and 90 manifest-only rows (84 VM, 6 Instant), no kept generations.
The oldest eligible expiry is 2026-08-13; newest is 2026-12-21. The aggregate query took
8.64 ms SQL / 1,325 ms request elapsed at 21:45 UTC (including deployed-settings lookup). No production mutation or deployment was performed.

Ninety-four rows are held by reason, never by ID: 88 unfinished captures and six contradictory
lifecycle rows. They are tracked in SAM idea
`01MB1TMYTYDSVZSPEW6P70H7FN`: three sleeping summaries without sleeping_at, two additional
sleeping markers without sleeping_at, and one error workspace. This is a conservative safety
exception to the all-rows-zero release target. The coordinator agreed to the narrower
176-safe/94-held scope. Reconcile that idea before expecting held rows to vanish. The operational
cron logs held capture and state counts separately. Final count and wake-admission proof were sent to the coordinator, who lifted the scope hold
subject to normal gates and a final pre-merge read-only recount. The independent Cloudflare
review compared the census predicate with selection, claim and deletion and passed.

Final read-only production census at 22:33 UTC on 2026-12-30 remains 176 eligible rows, 86 with
file-object keys: 148 VM and 28 Instant; save states available 64, degraded 32 and pending 80;
94 NULL sleep markers and 82 terminal failures. Summaries are stopped 107, failed 64, or
missing with no project 5. All lack pending captures/deadlines and kept generations. Expiry
range remains August 13–December 21. SQL 34.517 ms / 1,155 ms request, 2,958 rows read.
A separate read confirmed all five missing summaries have no project. No production mutation.
A final pre-merge recount remains mandatory; notify the coordinator if above 190 or a new
status appears. Natural new expiries are acceptable.

Final primary staging deployed exact integration commit `e541cfc57fff6b478f41b754080944d59b1101e8`
once on 2026-12-30, after main included PR #3392. The unchanged smoke suite passed 12 tests
with one optional audit skipped. The coordinator approved read-only observation of a naturally
expiring finished staging test save, paired with an own chat created after deployment. No
expiry, marker, generation or key edits were made.

The target still had its row and all three R2 objects at 23:05:37.919. Normal scheduled cron
removed the D1 row and cleanup intent and returned R2 404 for all three objects at 23:06:08.351.
The own sleeping control retained its row and all three objects at 23:06:20.531, then woke
through a normal prompt on a replacement VM and read its matching marker at 23:12:19.849.
At 23:36:41.527, a separate unfinished save was past its natural 23:34:11.711 expiry but kept
its row, generation, keys and all three objects. All 43 older unfinished captures stayed
unchanged; all 224 protected rows remained present, with no normal sleeping save due in the
window. Live proof is VM; real SQL covers equivalent Instant behavior.

Cleanup confirmed zero own workspaces, machines, active tasks and snapshot rows before
project deletion. The shared sign-in was revoked and its server session verified absent.
Primary staging was released at 23:37:42; staging2 and its Mac were untouched. The silent
47-second annotated MP4 was uploaded, downloaded by exact Library file ID, checked at phone
width and fully decoded. SHA-256 `f14c089c30c25c4beab3de89b817eef395401bcf2ea6117e9b0a6f0f09cefad3`.
The verified video and timeline are linked in [PR #3404](https://github.com/raphaeltm/simple-agent-manager/pull/3404).
Secret Scan passed at e541 in CI run 52864495282; its saved receipt artifact was downloaded
and the fingerprint verified before this docs/test-only follow-up.

The default observability-noise check FAILED before and after deployment. At 23:37 it found
zero new groups since deploy start 21:37:43.543968; two older groups grew by one HTTP410 and
two teardown-credential events, within baseline noise. No purge error signature appeared.
Pre-existing noise waived per Raphaël 2026-11-18; this is not a green noise check or a waiver
for new errors.

An earlier primary run at fe945f8fe showed 96 eligible D1 rows become zero after normal cron,
without verifying their R2 objects. Its own ended-chat purge was not shown. That incomplete
run left two completed real sleep saves under its deleted test project, to expire normally.
An attempted cleanup expiry update was denied and changed no row; no alternate credential
or mutation path was used. The later natural-expiry proof above supplies acceptance evidence.

After the owner-approved release (merge is not deployment), repeat the aggregate count and
verify the eligible expired awake-save backlog reaches zero, the 94 held exceptions stay
protected until reconciled, and no chat wake fails with a missing save. Record in the PR;
never run Deploy Production.

Local validation on the staged runtime included 774 affected tests across 45 files and the
18-task build; the earlier full API run passed 21,005 tests before integrating current main.
The final follow-up adds six no-project/no-summary cases: both runtimes purge the finished
control and retain a live saved workspace or queued chat task. All 75 focused SQLite tests
pass. Removing the saved-workspace guard once failed both matching controls; restoring it
and removing the queued-task guard failed both of its controls. Runtime sources were restored
byte-for-byte to e541. Seven original guard mutations and two terminal-admission/deadline
mutations also failed their targeted assertions. Three model negative controls failed as
intended: final safety, atomic ownership and fairness.

Fresh full local API validation finished 2026-12-31T00:18:28.884Z: Test Files 1317 passed | 4 skipped (1321); Tests 21305 passed | 8 skipped (21313); 1658.24 seconds, two workers.
The tested API file hash matches this follow-up, and runtime sources remain identical to e541.
Site lint, type checks, tests, production build and links all passed; both edited paragraphs
rendered correctly at 375px and 1280px with no horizontal overflow. Independent final
completion review passed checks A–F with no unresolved material finding. Final-head
CI/Sonar/review and the pre-merge production recount remain merge gates. This archive records
implementation and completed live proof; production release verification is still pending.

Deleting expired metadata also removes its old commit/branch hints for future archived-chat
forks; task/workspace branch fallbacks remain. Existing sleeping expiry has the same effect.

## Follow-up safety review and first staging attempt

The terminal-failure consumer audit found `sleep_after` also owns durable blocked-stop
reconciliation in `session-sleep-fallback-state.ts`; it must be NULL before cleanup, even for
`terminal_failed`. `rearmPreservationBlockedSleep` needs the exact source workspace in a live,
recovering, sleeping or stopped state, all excluded by the purge. Blocked-stop reconciliation
can publish notices/finalize failure but cannot restore files. The wake paths still require
sleeping state or a non-deleted workspace. Real SQLite tests now cover finished terminal failure
for VM and Instant, paired live-chat/workspace/task controls, final-delete resume/capture races,
and queued-deadline controls. Removing terminal-failure admission failed both runtime success tests; removing the deadline
guard failed both terminal-deadline controls and the unmarked-deadline control. Sources restored.

Read-only production marker count at 22:44 UTC on 2026-12-29 remained 176 eligible/86 file-key
rows: 94 NULL sleep markers and 82 `terminal_failed`, all with NULL deadlines, and zero
**kept-save feature** generations. SQL 15.673 ms / 979 ms request elapsed; age range unchanged.
The separately **held** 94 exceptions (88 unfinished captures and six lifecycle contradictions)
are not kept saves. Scheduled rows with NULL deadlines can also remain excluded indefinitely;
the follow-up idea tracks reconciliation instead of weakening the cleanup guard.

Staging2 deployed once at `71b7aa46c`; 12 smoke tests passed, with one optional audit skipped.
A real VM save restored its uploaded marker after wake. Explicit archive then deleted that
save through current cleanup, so this path did not demonstrate the historical cron bug.
The coordinator accepted constructing historical metadata on exact own test rows while
retaining real generations/files, with before/after evidence and every edited field disclosed.
No historical-row mutation was executed in this attempt: the deadline guard review required
another runtime revision and fresh staging. Do not treat the interrupted recordings as proof.
At 22:51, cleanup confirmed zero own workspaces, nodes, active tasks and snapshot rows; the test
project was deleted afterwards. One shared sign-in was revoked and verified absent. The Mac
was untouched and retained fresh heartbeats. Staging2 was released at 22:52, ahead of the next
task's original 23:12 turn. Primary staging was reserved for the subsequent candidate; the completed, released final proof is recorded above.
