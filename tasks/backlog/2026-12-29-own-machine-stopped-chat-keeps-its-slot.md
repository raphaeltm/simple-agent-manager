# A chat whose agent never started keeps its slot on an own machine

## Problem

On a person's own machine, a chat whose agent cannot start stays on the machine for good. SAM marks
its workspace `stopped`, but the slot remains: one idle `vm-agent` process, its hidden account, its
folder and (on a Mac) its access entries. Every failed start adds one more.

## Context

Seen on staging2 on 2026-12-29 with a real Mac, during the check of PR #3367, and not caused by it.
Two OpenCode chats failed with "agent credential missing". For each of them:

1. The task cleanup stopped the workspace.
2. The slot's last save failed: "snapshot control plane returned HTTP 410". By then the chat had ended.
3. About 15 minutes after the stop (`WORKSPACE_STOPPED_TTL_MS` is 5 minutes by default), the process, the
   folder and the entries were still there, and the machine's service had logged no delete. Deleting the
   workspace by hand worked at once.

Likely reason, from the code and not proven with stored data: SAM keeps work that it could not save, on
purpose, and treats these chats the same way although their agent never ran.

- The cleanup asks for a deletion, but `schedule()` stores none without a verified save
  (`apps/api/src/durable-objects/node-lifecycle-workspace-deletion.ts`, log
  `node_lifecycle.workspace_deletion_preservation_required`). The caller ignores the answer.
- The sweep skips the workspace for the same reason (`sweepStaleStoppedWorkspaces`,
  `apps/api/src/scheduled/node-cleanup/workspace-phases.ts`).
- The machine is told to keep it: `keptFilesRules` (`apps/api/src/services/machine-kept-files.ts`) counts a
  `stopped` or `error` workspace without a preservation receipt as wanted until a person deletes it.

On a rented machine the same leftover ends with the node. An own machine never ends.

## Acceptance Criteria

- [ ] The reason is confirmed from stored data before any fix: no deletion queue entry, the log line above,
      and the snapshot row.
- [ ] A chat whose agent never ran, so that there is nothing of the person's to lose, is removed from an
      own machine without help. All three places above agree on what "nothing to lose" means.
- [ ] A chat that did run and could not be saved is still never deleted silently. If it stays, the
      person can see it and remove it.
- [ ] A test enters through the failed agent start and ends with the removed slot, with a control for a
      chat that ran and has unsaved files.
