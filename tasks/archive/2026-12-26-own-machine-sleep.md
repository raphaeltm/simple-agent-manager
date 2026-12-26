# Sleep that keeps files on your own machine, and clean-up

Third of four PRs for idea `01KY7M8N1RBC4ZV6ZKSNG878B3`. After #3289 (machines run chats) and #3290 (screens).

## Problem

A chat on a person's own machine sleeps like one on a rented server: snapshot to R2, then all its files are
deleted at once. Waking downloads them again, possibly on another machine, and loses what a snapshot leaves
out (installed packages, build output, large files). The machine has the disk; the files can stay.

## Decisions (Raphaël, 2026-12-26)

- After the idle time (15 min): stop the chat's processes, keep its files. Wake on the same machine.
- Clean up after 7 days asleep, or when the disk reaches 80%. The small cloud backup stays as it is.
- At 80%: rebuildable files first (caches), then the longest-asleep chats with a complete backup. Never a
  running chat, never the owner's files. A new chat is refused only if that was not enough, saying the disk is nearly full.

## Research findings

- Sleep: snapshot, then an `automatic` deletion with `preservationExpiresAt` reaches the machine at once
  (`session-sleep-teardown.ts:scheduleSleepingWorkspaceDeletion`, `machine/server.go:deleteWorkspace`). An `explicit`
  deletion is a person's decision. So the machine can tell the two apart today.
- Wake: a NEW workspace id, `preferredNodeId: null` (`session-recovery-task.ts:startRecoveryTask`); a preferred node
  that is off fails permanently (`node-steps.ts:handleNodeSelection`), so it cannot be used as is.
- Machine search: `task-runner/machine-selection.ts:findUsableRunningNode`, best node first, skips silent ones.
- Restore: `server/session_snapshot_restore.go:restoreSessionSnapshot` = prepare repo, extract HOME, restore WIP, check git,
  load the agent session. With kept files only the first check and the last step are needed.
- The slot's folder is mounted at a path with the workspace id (`container.go:slotArgs`), so cwd changes at each wake:
  Claude's transcripts and git worktrees are keyed by absolute path.
- `state/` in a slot holds the old workspace's own database; it must not follow to the new workspace.
- Backups: `session_snapshots.workspaceId` names the last source; ttl in `getSessionSnapshotConfig(env).ttlDays`.
- Disk limit for new chats: `DEFAULT_WORKSPACE_ADMISSION_DISK_PRESSURE_THRESHOLD_PERCENT = 80`.
- The machine asks `POST /api/machines/:nodeId/token` every 2 minutes (`run.go:renewAndUpdate`).

## Design

1. **Keep.** On an automatic deletion the supervisor removes the containers, network and inner Docker volume, deletes `state/`,
   and keeps `home/`, `work/` and attachments. The slot record stays, with `keptAt` and without credentials.
   SAM hears "deleted" as today: nothing runs any more. An explicit deletion also deletes a kept folder.
2. **Continue.** The create call of a wake names the workspace it continues. If this machine keeps that one's folder (same
   project), it is renamed to the new slot's folder, and the slot's agent is told its files are there. It then skips
   download, HOME and WIP. If the folder is gone, everything works as today from the backup.
3. **Same machine first.** A wake prefers the machine of its last workspace if it answers and has room, else any other.
4. **Same path.** Slots see their folder at one fixed path, so transcripts and worktrees keep working after a wake.
5. **Clean-up.** With the token request the machine reports what it keeps; SAM answers which are no longer wanted (chat archived,
   deleted or slept elsewhere since) and the two limits (days, disk percent). The machine deletes unwanted and too old
   ones, and at the disk limit first caches of kept chats, then the oldest kept ones. Everything it logs, it reports.

## Implementation checklist

- [x] Machine: keep, continue, explicit deletion of a kept folder, crash in each step (`internal/machine/keeping.go`)
- [x] Machine: fixed path inside slots; attachments folder where snapshots look (`container.go:slotInside`)
- [x] Machine: clean-up by age, by SAM's answer, by disk; caches first; never a chat in use (`keeping.go:tidy`)
- [x] Machine: a chat's files keep their old name on record until it sleeps again, so a wake that fails late, or is
      stopped and tried again, still gives them back (`keeping.go:giveBack`, `takeBack`)
- [x] Agent: restore uses kept files (`session_snapshot_restore.go`), and the backup when there are none
- [x] API: `continuesWorkspaceId` in the create call; wake prefers its machine; answer to the kept list; one admin setting
      (`machines.keepFilesDays`; the disk limit is the one that already stops new chats)
- [x] API: a switched-off machine's chats: deletions are repeated until the machine is back or removed; the machine also
      names its workspaces and hears which ended; the workspace sweeps include `user-owned` nodes
- [x] Disk full: sentence for the person (`machine-pool-error.ts`)
- [x] Disk sync when a chat goes to sleep (`keepFiles`). Old images, Node and Docker client versions after updates:
      deferred to `tasks/backlog/2026-12-26-own-machine-old-versions.md`
- [x] Update safety: `internal/machine/trial.go`
- [x] Screen: sleeping chats and their size on the machine page, help page text
- [x] Tests: vertical slice sleep -> keep -> wake, also on a real Docker (`container_live_test.go`: awake in 0.9 s)
- Staging with a real machine (sleep, wake with the files a backup leaves out, archive, machine off): recorded in PR #3290, which has the screen and this

## Acceptance criteria

1. A chat that slept and wakes on its machine has every file, also those a backup leaves out, and answers with its memory.
2. With the machine off, the chat wakes on another machine of the pool from the backup, or says why it cannot.
3. Archiving or deleting a sleeping chat removes its files from the machine within minutes of it being on.
4. After 7 days, or at 80% disk, kept files go in the promised order. A chat whose files made room still wakes from its backup; after 7 days that has expired too.
