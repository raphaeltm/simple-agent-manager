---
paths:
  - 'packages/vm-agent/**'
  - 'apps/api/src/services/session-snapshot-*.ts'
---

# Snapshot Capture Cost Must Scale With the Session, Not the Repository

## When This Applies

Any change to session snapshot capture or restore: `packages/vm-agent/internal/server/session_snapshot*.go` and the control-plane snapshot routes and services in `apps/api/src/services/session-snapshot-*.ts`. That covers anything producing artifacts, manifests or diagnostics for a sleep, an eviction or an idle checkpoint.

## Why This Rule Exists

On 2026-10-03 idle VM sessions had stopped sleeping across the fleet: 359 rejected snapshot completions across 54 workspaces since 2026-09-26. Three capture costs grew with things the session never created:

1. **The WIP bundle packed the whole branch history.** It was 246.6 MiB for this repository, after growing about 100 MiB in ten days, and it starved HOME of the shared 256 MiB budget.
2. **The skipped-file list grew with HOME's file count.** It pushed `POST /session-snapshot/complete` past the 256 KiB JSON limit, and the control plane answered 400 "Snapshot request body is too large".
3. **Size checks ran one `docker exec` per tracked file.** At 7,086 files each capture took about 10 minutes with no progress callback, far beyond the control plane's 2-minute no-progress watchdog.

Sleep requires a complete snapshot (#2208), so every attempt failed. The repairable-capture retry loop then re-uploaded the bundle every 10 to 15 minutes, and nothing deleted failed generations: R2 grew from 53 to 137 GB in four days.

## Hard Requirements

1. **Artifacts carry only state the wake side cannot fetch again.** The repository bundle excludes verified published history (`snapshotWIPBundleBasis`): resolve the live default and retained history archive tags (`refs/tags/archive/*`, commit targets retained until dependent snapshots expire; blob archives are unsupported), not only cached `origin/HEAD`. Keep feature-branch-only and ordinary-tag-only commits inside WIP, even if the branch exists at capture: it can disappear during sleep. Missing ancestry may be fetched only after verifying server filtering, with a commit-only filter; request missing annotated archive objects only when the default leaves historical roots uncovered, never unknown-type tag tips; choose local graph boundaries so packing cannot lazily fetch excluded trees/blobs. Test absent/stale/changed defaults and remote advancement. Capture order is required HOME (the agent's session state), then the WIP bundle, then optional HOME in the room that is left. If the first two do not both fit, the repository goes first (`snapshotArtifactCapture.capture`). Serialized artifact sizes must fit the shared budget before upload.
2. **A restore that depends on fetchable state fetches it first, and fails visibly if it cannot** (`ensureSnapshotBundlePrerequisites`).
3. **Inspect entries in batches, never one process or `docker exec` per file.** Use one `git cat-file --batch-check`, one `find`, one `tar`.
4. **Diagnostics sent to the control plane fit the receiver's limit.** `boundSnapshotSkippedEntries` sizes the skipped list against `config.jsonBodyMaxBytes`, keeps failures first and summarizes the rest.
5. **Long phases report progress more often than the no-progress watchdog fires.**
6. **A capture generation that cannot complete releases what it uploaded** (`apps/api/src/services/session-snapshot-capture-cleanup.ts`).
7. **New HOME exclusions are capture-only by default** (`homeCaptureExcludePrefixes`). Restore rejects archives containing a restore-time excluded path, so adding a path to `homeExcludePrefixes` stops older snapshots that contain it from waking.
8. **Only lost data degrades a snapshot.** An entry restore could never recreate and whose loss loses no data (a socket, FIFO or device, or a link inside the root or into runtime or system directories such as `/tmp` or `/usr`) goes in `manifest.omitted`, not `skipped` (`nonRegularSnapshotEntry`). A link to data outside the root still degrades inside agent session state: the walk does not follow it. A 23-byte PulseAudio link from Chromium marked snapshots `entries-skipped`, sleep refused them, and chats slept through the fallback without their files (2026-12-09).
9. **Bulk uploads do not use the control-plane transport.** Its 10 s response-header timeout suits small JSON callbacks. R2 checksums a whole artifact before it answers, so artifact PUTs use `config.NewSnapshotArtifactUploadClient` (`SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT`) and report progress while they wait.
10. **Optional files never cost the session its conversation.** Only agent session state (`snapshotHarnessPaths`) and the repository are required. When a file names the current conversation, it is saved first with its folders, whatever its size, the root that holds it goes before the other agent folders (`captureRequired`), and other harness files of 8 MiB or more are optional (`planRequiredSnapshotGroups`). Smallest-first alone left the conversation out of a chat with about 770 MB of agent state, which then failed three sleeps (2026-12-28). Only files new to Git may be left out of the repository, never a committed file, also not one that Git recognizes as moved, or the wake would delete or undo work (`snapshotTreeWriter`). Left-out repository files, `~/keep` and attached files are marked `important`, and SAM asks the agent about them before an unattended sleep (`askAgentBeforeSleep`). Everything else in HOME, `~/keep` and attached files is optional: an entry that is too big, unreadable, vanishing or over a listing cap is recorded in `manifest.leftOut`, keeps the snapshot `available`/`none`, and is named to the woken agent. A new harness must add its session state to `snapshotHarnessPaths`, or it is saved last. A Go toolchain whose archive was 4% over the budget cost a session all its files (2026-12-24).
11. **The limit applies to bytes written, archive overhead included**, not to a sum of file sizes, and a group that does not fit is truncated back out whole (`session_snapshot_home_writer.go`).
12. **A new archive encoding needs both sides' consent.** The agent compresses only when `prepare` offers it and says in the restore request what it reads (`session-snapshot-compression.ts`); older plain archives keep restoring.
13. **The trace says what happened, and stores no signed URL.** A capture that completes with an incomplete snapshot is traced `degraded` with its failed phase, never `success`, and writes a `platform_errors` row, as do failed captures and fallback sleeps (`session-snapshot-failure-report.ts`). Every snapshot diagnostic drops URL query strings (`sanitizeSnapshotDiagnostic` in the agent, `sanitizeSnapshotDiagnosticText` in the API): a Go transport error quotes the presigned URL it failed on. During the 2026-12-02..07 R2 credential outage every sleep lost its files while every trace said `success`.

## Required Tests

- **History much larger than the WIP.** Use a repository whose default-branch history dwarfs the work in progress. Assert bundle size and prerequisites, then restore into a fresh clone, including one that lacks the prerequisite.
- **HOME that overflows the budget.** Drive it through `hibernateSessionSnapshot` against a control plane that enforces the JSON limit.
- **Size checks over many entries.** Assert a constant number of commands.
- **HOME with a link, socket and FIFO** through `hibernateSessionSnapshot`, in both runtimes: the snapshot is `available/none` and lists them as omitted.
- **HOME with an oversized optional folder, an unreadable file and a required file that does not fit**, in both runtimes, through capture and a real restore (`session_snapshot_home_tiers_test.go`).
- **More agent state than fits, with a large and a small conversation**, for each agent in both runtimes: the conversation and the mode of its folder survive a real restore (`session_snapshot_conversation_first_test.go`).
- **A save that takes longer to download than a callback may** wakes, and a stalled download stops (`session_snapshot_restore_download_test.go`).
- **A slow object store and an upload that times out**, asserting the degraded trace and that neither the manifest nor the trace contains the URL query.
- **Discrimination.** Revert each guard once and confirm only its test goes red (rule 62).

## References

- Task: `tasks/archive/2026-10-03-session-snapshot-sleep-loop.md`
- Task: `tasks/archive/2026-12-10-session-sleep-failure-causes.md` (requirements 8, 9 and 13)
- Task: `tasks/archive/2026-12-25-sleep-keeps-what-matters.md` (requirements 10-12)
- Task: `tasks/archive/2026-12-26-sleep-asks-the-agent.md` (requirements 1 and 10)
- Task: `tasks/archive/2026-12-28-sleep-save-size-admin-setting.md` (conversation first, save size and retention as admin settings)
- `.claude/rules/54-vm-agent-rollout-compatibility.md`: old agents and old snapshots keep working
- `.claude/rules/61-guards-must-cover-every-runtime.md`: standalone (Instant) and container (VM) capture paths
- `.claude/rules/62-tests-must-observe-the-real-trigger.md`
