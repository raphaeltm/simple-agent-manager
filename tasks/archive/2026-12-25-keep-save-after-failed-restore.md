# Keep a sleeping chat's save when its restore fails on wake

SAM idea `01MAQ96J8JVXT2E0KJC0BVSBZR`, SAM task `01MAQD919ZB4JKG7T9QTJBDKGD`.

## Problem

When a sleeping chat wakes and its files cannot be restored, SAM starts a fresh agent. The chat
does not say that files are missing, and the next completed sleep deletes the old save. Unpushed
commits and uncommitted edits from before the first sleep are then gone.

## Research findings

1. **VM, confirmed.** `restoreSessionSnapshot` (`packages/vm-agent/internal/server/session_snapshot_restore.go`)
   returns any failure as `degraded`; `snapshotRestoreOutcome`
   (`apps/api/src/services/agent-session-bootstrap.ts`) then starts a fresh agent.
2. **Instant differs from the original report.** `wakeFromSnapshot`
   (`apps/api/src/durable-objects/vm-agent-container.ts`) retries a degraded restore up to
   `CF_CONTAINER_RECOVERY_MAX_ATTEMPTS`, then fails the chat. No fresh agent starts, so the save is
   not overwritten, but nobody can reach it before it expires.
3. **Notice, confirmed.** `FRESH_START_NOTICES.degraded_restore`
   (`apps/api/src/services/agent-session-acp-lifecycle.ts`) does not mention missing files.
4. **Deletion, confirmed.** `completeSessionSnapshot` deletes the replaced generation's keys. The
   other deleters of a completed generation are the expiry purge
   (`apps/api/src/scheduled/session-snapshot-purge.ts`) and `deleteSessionSnapshotState`. The
   abandoned-capture cleanups only touch generations that never completed.
5. **Production counts (2026-12-25, latest restore per chat, aggregates only).** VM: 78 restored
   (43 in the last 7 days); 7 failed while restoring files (6 in the last 7 days). 38 more
   `degraded` rows had saved no files, and 3 failed only in the agent session. Instant: 1 restored,
   1 failed in Git.
6. **Cause of all 6 recent failures.** `tar` exits 2 with `.claude: Cannot utime: Operation not
permitted`: the container's existing `~/.claude` belongs to another user. Every file had been
   extracted. `--no-overwrite-dir` does not help, because tar then fails on chmod.
7. The workspace upload endpoint (`handleFileUpload`) exists in every deployed agent and on both
   runtimes, with a 50 MB limit per file, so a save has to be sent in parts.

## Design

- Additive table `session_snapshot_kept_saves`, one row per chat and generation. It references the
  existing R2 objects; nothing is copied. The row is written before the fresh agent starts.
- `completeSessionSnapshot` and the purge leave a kept generation's objects alone.
- Kept for 7 days, the same as a chat's own save, so a chat that can still wake can always reach
  it. At most 10 per chat; at the limit the newest is refused and the oldest is never pushed out.
  Both are admin settings.
- Recovery: MCP tool `recover_saved_files`. It lists the chat's kept saves, sends one to the
  workspace in parts, and adds a script that unpacks it into a separate folder and Git worktree.
- The VM agent reports which parts were restored. An older agent does not, so SAM keeps the save
  and says it could not confirm that everything came back.
- Instant keeps its retries. On the last allowed attempt a degraded restore starts a fresh agent
  with the same notice, instead of failing the chat.

## Implementation checklist

- [x] Reproduction test that fails on main (failed restore, second sleep, save deleted)
- [x] Migration, schema and kept-save service (keep, list, discard, sweep)
- [x] Protect kept objects in `completeSessionSnapshot` and the expiry purge
- [x] Delete kept saves on chat close or archive by the owner, project delete, account delete and expiry
- [x] Admin settings for retention and the per-chat limit
- [x] VM wake: keep the save, accurate notice per case, tell the fresh agent
- [x] Instant wake: fresh start on the last attempt, same notice and instructions
- [x] Go: `restoredParts` in the degraded response
- [x] Go: do not fail a restore on a folder owned by another user (finding 6)
- [x] `recover_saved_files` tool and unpack script
- [x] Public docs

## Acceptance criteria

- [x] After a failed restore and another sleep, the earlier unpushed commit and uncommitted edit are
      recovered byte for byte through the real tool and script
- [x] After a successful restore the old save is replaced and deleted as before
- [x] A second failed restore does not remove the first kept save
- [x] Expiry, chat close or archive by the owner, and project delete leave no R2 objects behind
- [x] Another chat, user or project is refused, and no storage key appears in any output
- [x] VM and Instant, and an older VM agent with the new API, are covered by tests
- [ ] Staging: a real failed restore on each runtime shows the notice and the files are recovered

## Post-mortem

- **What broke:** a chat that slept, failed its restore and slept again lost its unpushed commits and
  uncommitted edits for good, and its notice did not say that files were missing.
- **Root cause:** `completeSessionSnapshot` deletes the previous generation's objects because the new
  save replaces them. That holds only if the new save contains the old one. After a failed restore it
  does not, and nothing recorded that. The recent failures themselves came from `tar` failing to set
  the time on a folder owned by another user, after it had extracted every file.
- **Why it was not caught:** tests covered a failed restore and a completed sleep separately, never one
  after the other. Losing the save produced no error.
- **Class of bug:** a replacement is taken as proof that the replaced thing is no longer needed.
- **Process fix:** `apps/api/tests/integration/session-kept-saves.test.ts` drives sleep, failed wake,
  sleep and recovery through the real code, with a control for the successful restore.
