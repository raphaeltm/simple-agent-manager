# Raise the sleep save limit to 1 GiB and make it an admin setting

Idea `01MAYPR6EYCW0GJ41E6DX81646`, approved by Raphaël on 2026-12-28 (inbox item
`ask:01MAYPRKGZB290QRVKKDN93VX7`). No total-size cap and no eviction of old saves: out of scope.

## Problem

A production chat failed to sleep three times on 2026-12-28 (15:30, 15:36, 15:42 UTC). Its agent
state outside the repository was about 770 MB, the save limit is 256 MiB after compression, and
the file that did not fit was the current conversation, reported as "snapshot budget exhausted".
The agent had to delete files before the chat could sleep.

Three things are wrong:

1. The limit is small. In production 82% of saves are under 64 MB and under 1% reach the limit,
   but a chat that does reach it loses its conversation.
2. The limit and the 7-day retention are Worker environment variables
   (`SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES`, `SESSION_SNAPSHOT_ENTRY_THRESHOLD_BYTES`,
   `SESSION_SNAPSHOT_TTL_DAYS`). Changing one needs a redeploy.
3. Required agent state is saved small files first and the large conversation file last, so the
   conversation is the first thing lost when the state does not fit.

## Research findings

1. `planRequiredSnapshotGroups` (`packages/vm-agent/internal/server/session_snapshot_home_plan.go`)
   packs harness files under 8 MiB into chunk groups in listing order and appends the large
   conversation-owned files after them, smallest first. `saveGroups` writes groups in that order,
   so the conversation is written last. → G1
2. A file restored before its folder entry gets a folder created `0755` (`restoreEntry` in
   `session_snapshot_home_restore.go`), and a later folder entry with full owner permissions does
   not change it. A conversation moved to the front must take its parent folder entries with it.
   → G1
3. **Blocker.** `snapshotDownload` (`session_snapshot.go`) uses `controlPlaneHTTPClient(0)`, whose
   timeout is `HTTP_CALLBACK_TIMEOUT` (30 s) for the whole request including the body. A 1 GiB
   save needs 36 MB/s to wake. The idle reader already there bounds a stalled transfer. → G2
4. `snapshotCaptureHomeLimits` (`session_snapshot_left_out.go`) applies a per-file limit only when
   the entry threshold is below the budget. Both default to 256 MiB, so raising only the budget
   would switch on a 256 MiB per-file limit. → A2
5. Restore refuses an artifact larger than the budget the control plane sends at restore time
   (`snapshotRestoreHomeLimits`, VM WIP restore). A save made under a larger limit would stop
   waking when the limit is lowered (rule 71). → A4
6. `owner-session-snapshot-export.ts` refuses a WIP bundle over the current budget; same class.
   → A5
7. Consumers of the three values, all through `getSessionSnapshotConfig`: prepare (config sent to
   the agent, `expires_at`), sleep placeholder, completion (`expires_at`, total size check),
   upload URL and Worker upload size checks, sleep commit (`expires_at`), restore response, owner
   export, the sleep question, the `get_instructions` sleep paragraph, provider-limit parking and
   the preservation receipt. → A3
8. `resolveAdminSetting` returns the registry default, not the environment value, when D1 fails,
   and `legacyEnvironment` parses the variable in the setting's unit and drops an out-of-range
   value silently. The size variable is in bytes and the setting is in MB. → A1, A2
9. The deploy always sets `SESSION_SNAPSHOT_TTL_DAYS` from Pulumi (`sync-wrangler-config.ts`).
   The two size variables are optional GitHub Environment variables; neither `production` nor
   `staging` sets them (checked 2026-12-28 through the GitHub API). → A1, A2
10. The purge cron reads only the stored `expires_at`, and no R2 lifecycle rule covers
    `session-snapshots/`. A new retention applies to saves completed or slept afterwards; chats
    already asleep keep their date. → docs
11. A self-hosted box without a static store key uploads through the box, which refuses a body
    over 1 GiB (`CELLD_MAX_REQUEST_BODY_BYTES`, `selfhost/object-urls/signer.ts`). A larger limit
    would let the agent build a save it cannot upload. → A2
12. R2 accepts 5 GiB in one PUT; the agent uploads with one streaming PUT and no multipart.
13. Fixed deadlines a larger save has to fit in: whole capture or restore 15 min
    (`SESSION_SNAPSHOT_OPERATION_TIMEOUT`), upload URL 15 min, sleep claim lease 10 min, final
    eviction capture 300 s, Instant wake 120 s for launch plus restore. → throughput section,
    staging
14. Old agents keep working: they read the limits from `prepare` and `restore`, so the larger
    limit reaches them without an agent change. Their restore download keeps the 30 s bound until
    they are replaced; the agent change rotates the fleet once (rule 54). → PR text

## Throughput (rule 81)

Measured in the incident: capture about 29 MB/s, upload about 25 MB/s (250 MB in 8.7 s and 10.5 s).

Capture and upload run one after the other inside the same deadline, so the slowest speed that
still fits is `2 × size ÷ deadline` when both phases run at that speed. Both deadlines are assumed
to cover both phases; for the 300 s eviction that is the conservative reading.

| Save size       | Capture + upload at measured speed | Slowest speed, for each phase, that still fits                    |
| --------------- | ---------------------------------- | ----------------------------------------------------------------- |
| 1 GiB (default) | about 1.3 min (35 s + 41 s)        | 2.3 MiB/s for the 15 min bound, 6.8 MiB/s for the 300 s eviction  |
| 2 GiB (maximum) | about 2.6 min (71 s + 82 s)        | 4.6 MiB/s for the 15 min bound, 13.7 MiB/s for the 300 s eviction |

The admin maximum is 2048 MB as a margin, not a break point: at the measured speeds 2 GiB takes
about 155 s to save, inside the 300 s eviction capture, and about 85 s to download, most of the
120 s an Instant wake has for launch plus restore. A missed eviction deadline keeps the earlier
checkpoint.

Restore has no measurement above 40 MB. Staging must measure a wake of a save larger than
256 MiB on a VM and on Instant, against the 15 min and 120 s bounds.

## Checklist

Control plane (`apps/api`):

- [x] A1. Admin setting `sessionSnapshots.keepDays` (default 7, 1 to 365), next to
      `sessionSnapshots.uncompressedMaxMb`, with `SESSION_SNAPSHOT_TTL_DAYS` as the fallback when
      no value is saved.
- [x] A2. Admin setting `sessionSnapshots.saveMaxMb` (default 1024, 256 to 2048). One resolver
      returns the save limit, the per-file limit and the retention: a saved setting wins, then the
      environment variable, then the default. The per-file limit follows the save limit unless
      `SESSION_SNAPSHOT_ENTRY_THRESHOLD_BYTES` is set. The limit is capped at what the upload path
      accepts on a keyless self-hosted box. Each setting is read alone. When one cannot be read
      (D1 failure or an unusable stored value): the size uses the value this isolate read last,
      else the environment and the default. The retention never uses a remembered value, which
      an admin may have raised since: the save is kept 365 days, or the variable's days if that
      is more, so it is never deleted early, and agents are told no number of days
      (`ttlDaysKnown`). Each case is logged (`session_snapshot.limits_unavailable`).
- [x] A3. Every consumer in finding 7 reads the resolver; `getSessionSnapshotConfig` keeps only
      the values that stay environment-only.
- [x] A4. The restore response sends a budget of at least the stored artifact sizes.
- [x] A5. Owner export does not refuse a stored WIP bundle because the limit was lowered.

VM agent (`packages/vm-agent`):

- [x] G1. The current conversation's files, with their parent folder entries, are saved before
      the other required state. Unrecognized conversations keep today's order.
- [x] G3. Review round 1: the agent folder that holds the conversation is saved before other
      agent folders (`captureRequired`), so a second agent's folder kept outside the usual
      place cannot use the room the conversation needs.
- [x] G2. The restore download is bounded by the snapshot operation timeout and the idle reader,
      not by the 30 s callback timeout.

Tests:

- [x] T1. Go, both runtimes, through `hibernateSessionSnapshot` and a real restore: required state
      larger than the budget, conversation larger than one chunk; the conversation comes back
      with its folder's mode. Red before G1. Files of the conversation's helpers (a folder named
      after the session) stay required and are covered by the plan order in T2, not by the
      round trip.
- [x] T2. Go: plan order for a recognized conversation, including parent folders, and unchanged
      order for an unrecognized one.
- [x] T3. Go: a restore whose download takes longer than `HTTP_CALLBACK_TIMEOUT` succeeds, and a
      stalled one still fails. Red before G2.
- [x] T4. API: resolver precedence (saved setting, environment, default, D1 failure, box cap),
      on a real SQL engine through the admin settings store.
- [x] T5. API routes: a 300 MiB artifact is accepted at upload URL and completion with defaults;
      one over the limit is refused; `expires_at` follows the retention setting.
- [x] T6. API: restore response after the limit is lowered still admits the stored save; owner
      export likewise.
- [x] T7. Existing tests that pin 256 MiB or read the old config are updated.
- [x] T8. Review round 1, agent: a conversation larger than the whole limit is named as lost
      (`TestSleepNamesAConversationThatCannotFitAsLost`); the conversation is saved before another
      agent folder (`TestSleepSavesTheConversationBeforeAnotherAgentFolder`); a save above the
      agent's own 100 MiB fallback sleeps and wakes with the delivered limit
      (`TestSleepAndWakeUseTheDeliveredLimitAboveTheAgentFallback`); the slow-download bound is
      asserted as a deadline, not any error.
- [x] T9. Review round 1, API: the real routes at the default 1 GiB limit (relay upload,
      completion at the exact boundary and one byte over, limits in the prepare response); a
      setting that cannot be read (never read, read before, nothing saved, one unusable value).

- [x] T10. Review round 2: the three size checks (upload link, relayed upload, completion) with
      a saved 2048 MB and a saved 256 MB, each on an installation with a readable settings table,
      and each check swapped once for the fixed default to see the tests fail; the wake applies
      the limit it was sent, driven through the restore request
      (`TestAWakeAppliesTheSaveLimitItWasSent`, red when the wake ignores the limit); retention
      and agent instructions when the setting cannot be read.
- [x] T11. Review round 3: a size an admin reset is not remembered when the database then
      fails (red when only saved values are remembered).

- [x] A6. Found while checking rule 81: the owner export hashed the whole stored bundle inside one
      idle window (30 s in all), which a 1 GiB bundle needs 34 MiB/s to pass. The hash check now
      stops only when no bytes arrive for one idle window (`streamMatchesHash`), with a
      slow-but-steady test next to the existing stalled test.
- [x] Docs, comments, rule 78 and the product changes page are updated in the same PR.
- [x] PR text says: old agents get the larger limit from `prepare` and `restore` without an agent
      change, keep the 30 s restore download until replaced, and this agent change rotates the
      fleet once (finding 14, rule 54).

Staging (real machines, final head; findings 3 and 13 and the restore measurement above). These
four run after the last commit of this branch, because the recording must be of the merged head
and a later commit would need a new one. Their results are not ticked here: they are in PR #3347
under "Staging Verification Evidence" and its video, and the PR does not merge unless all four
pass.

- [ ] S1. VM chat: a save close to 1 GiB after compression completes with no setting saved, and
      the chat wakes with the same files (checksum). Capture and wake times recorded against the
      15 min bound.
- [ ] S2. Instant chat: the same, with the wake timed against the 120 s launch plus restore bound.
      2,048 MB is the highest setting and is not measured here unless said so in the PR.
- [ ] S3. Admin → Settings at phone width: change the save size and the retention; the next save
      uses both (limit sent to the agent, `expires_at`) without a deploy. Settings reset after.
- [ ] S4. VM heartbeat and workspace access on the freshly provisioned node; test nodes and
      workspaces deleted afterwards.

Docs (same PR): `guides/admin-settings.md`, `guides/instant-sessions.md`,
`guides/session-troubleshooting.md`, `reference/configuration.md`, other pages that state
256 MiB or the variables, `apps/api/.env.example`, `env.ts` comments, the env-reference skill,
and rule 78 if its text names the fixed budget.

## Acceptance criteria

- With no setting saved and no variable set, a save of up to 1 GiB after compression completes
  and wakes on a VM and on Instant (staging, real machines).
- An admin can change the save size and the retention in Admin → Settings on a phone-width
  screen, and the next save uses the new values without a deploy (staging).
- When required state does not fit, the current conversation is in the save (T1).
- A save made under a larger limit still wakes after the limit is lowered (T6).
- An installation that sets the existing variables and saves no setting behaves as before (T4).
- `pnpm quality:runtime-tunables` passes with no new baseline entry.

## Discoveries during implementation

- Proof that each test can fail (rule 62). Agent: putting the conversation back in size order turns
  both round-trip tests red with the production message ("snapshot budget exhausted"); leaving its
  folders out of the first group turns the round-trip tests red on the folder mode (0755, want 0700) and the plan test red; the old 30 s callback client turns the slow-download test red on
  both runtimes. API: dropping the stored-size floor, the box cap, the saved-only precedence, the
  old export limit and the total export timer each turn their own test red.
- `pnpm quality:runtime-tunables` reports nothing for this change. In this workspace it lists
  eight `ARTIFACTS_BROWSE_*` names once the packages are built, and passes in CI where they are
  not: filed as `tasks/backlog/2026-12-28-runtime-tunables-check-depends-on-built-packages.md`.
- Two agent tests read the real `/workspaces/.private` folder and fail in a SAM workspace that has
  an attached file: filed as `tasks/backlog/2026-12-28-vm-agent-snapshot-tests-read-host-private-folder.md`.
- Kept saves: ten per chat at the new 1 GiB limit bound a chat at 10 GiB (was 2.5 GiB).
- Review round 1 found that a failed or unusable settings read shortened retention to the registry
  default. A test of the first fix then caught a lost update: the two settings are read side by
  side, and each read replaced the other's remembered value. The record is now one object per
  database, changed in place.
- `SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES=1GiB` parses as 1 byte (`parsePositiveInt` uses
  `Number.parseInt`). This is unchanged from main; an admin can now override it with a saved
  setting. Left as it is.
- Until a value is saved, the `saveMaxMb` card showed 1,024 (default) even when the byte variable
  set another size. Changed in review round 3 below.

- Review round 2 decisions. A valid large save is refused while the size setting cannot be read
  and this isolate never read it: the limit is then unknown, and the agent retries the save. The
  `markSessionSnapshotSleeping` variant without an environment stamps the default 7 days; only
  tests call it. Both are left as they are.
- Review round 2 found that the retention fallback also fired in two test fixtures that had no
  settings table, which showed the fallback read "cannot be read" where production reads "nothing
  saved". The fixtures now have the table.

- Review round 3 (CodeRabbit on PR #3347), all fixed in this branch:
  - [x] A capture that was running when the size setting changed was checked against the new
        value at upload and completion, so a save that fit the limit it was given could be
        refused (an admin lowering the size, or two Workers holding different values for up to a
        minute after a raise). `prepare` now records the limit it gave
        (`session_snapshots.capture_budget_bytes`, migration 0286, additive) and the three
        checks use it (`resolveSessionSnapshotCaptureBudgetBytes`). A capture with no recorded
        limit is checked against the current setting, as before. Only `prepare` creates a capture
        generation, and both of its writes record the limit; the writers that clear the
        generation leave no capture for an upload to match.
  - [x] Admin → Settings showed the default while `SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES` decided.
        The card now shows the variable in megabytes, from the same reading the limit uses
        (`legacySessionSnapshotSaveMaxBytes`), and `keepDays` shows a variable above 365 too.
  - [x] Docs: the small-file share is 4 MiB at the 1 GiB default, not 1 MiB; the self-hosting
        guide says a chat already asleep keeps its expiry date.
  - [x] The throughput table counted one phase. It now counts capture and upload.
  - Each new guard was reverted once; the route, real-database and settings tests named for it
    went red and nothing else did (seven reverts).

## References

- Rules 78, 81, 54, 61, 62, 70, 71, 07
- `tasks/archive/2026-12-25-sleep-keeps-what-matters.md`, `tasks/archive/2026-12-26-sleep-asks-the-agent.md`
