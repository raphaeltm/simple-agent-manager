# Stop on an own machine ends the chat's processes and keeps it continuable

## Problem

Pressing Stop on a workspace that runs on a person's own machine (Mac or Linux, `nodes.node_class =
'user-owned'`) stops the coding agent but leaves the rest of the chat running on the machine: the
per-chat agent and any background process the chat started. The slot stays taken, and the chat is
left in a state from which it can neither sleep nor wake (`sleepWorkspaceSession` refuses a
`stopped` workspace, and the chat's sleep route answers "No active workspace").

Seen on staging2 with the rented test Mac on 2026-12-30 (reported by task
01MAXAJDX71BN0KBAC5SD3SJ5V). Stop is reachable from the Node page workspace card and the Workspace
page sidebar.

Required outcome for an own-machine Stop: every process of the chat's slot ends, the chat's files
are kept as they are for a sleeping chat, the slot is free, and the chat continues later the same
way a sleeping chat does.

## Research: the path of Stop today

1. Web: `stopWorkspace()` (`apps/web/src/lib/api/workspaces.ts`) posts to
   `POST /api/workspaces/:id/stop`, from `useWorkspaceCore.handleStop` and
   `Node.tsx:handleStopWorkspace`.
2. API: `workspaceStopRoutes` (`apps/api/src/routes/workspaces/workspace-stop.ts`). For every
   non-Instant node it claims `stopping`, calls `stopWorkspaceOnNode`
   (`services/node-agent.ts`, `POST /workspaces/:id/stop` on the node), finalizes the stop
   (`finalizeWorkspaceStopOnNode`), schedules the ordinary stopped-workspace deletion
   (`NodeLifecycle.scheduleWorkspaceDeletion`) and hands off the node. It has no `node_class`
   branch.
3. Machine service (`packages/vm-agent/internal/machine/server.go`): it has no route of its own for
   `/stop`, so the catch-all `server.proxy` forwards it to the slot's agent.
4. Slot agent: `Server.handleStopWorkspace` (`internal/server/workspace_controls.go`) stops the
   workspace's agent sessions and marks the runtime stopped. It does not end the slot: on a Mac the
   account and its processes stay (`accountLauncher`), on Linux the slot's container stays
   (`containerLauncher`); the slot agent cannot stop the container it runs in.
5. Why nothing follows: the deletion queue sends a deletion to a machine only as an `automatic`
   (files-kept) deletion, and only when `automaticDeletionPreservationExpiresAt`
   (`services/workspace-deletion-preservation.ts`) finds a completed sleep snapshot for the
   workspace. A Stop takes no snapshot, so the deletion is deferred indefinitely.
6. On a rented VM the same Stop is harmless: the node stops the workspace's container, which ends
   every process in it.

### The sleep path, which already does the right thing on an own machine

`sleepWorkspaceSession` (`services/session-sleep-execution.ts`) captures a snapshot, calls the same
`stopWorkspaceOnNode`, marks the workspace, agent session, task and ProjectData session `sleeping`,
and `scheduleSleepingWorkspaceDeletion` (`services/session-sleep-teardown.ts`) schedules the
deletion with no delay. The queue then finds the completed snapshot and sends the `automatic`
deletion; the machine service (`server.deleteWorkspace` → `slotManager.markDeleting(keepFiles)` →
`slotManager.remove` → `launcher.Remove` + `keepFiles`) ends every process of the slot, frees it and
keeps the chat's files. A new message wakes the chat from those files (`continueFiles`). This path
is proven live on the test Mac (coordinator, 2026-12-30), and deletion of the stopped chat was seen
to end every process of its account.

### Proxy check (rule 74)

- Condition: "the chat's processes on the machine have ended, and its files are kept".
- Signal today: "the slot agent acknowledged Stop". On a VM the two coincide because the container
  stop ends everything; on an own machine they diverge, because the acknowledgement covers only the
  agent sessions.

## Decision

For a workspace on an own machine, the Stop route runs the explicit, person-requested sleep that the
chat's Sleep button runs (`sleepWorkspaceSessionForRequest`, owned by the NodeLifecycle DO so it
outlives the request) and answers with its result. Refusals use the same person-facing messages as
the chat Sleep route (shared helper). A workspace that cannot sleep (no agent to save, `creating`,
`error`, already `stopped`) is refused with a clear message pointing to Delete, rather than stopped
in a way that leaves processes running. Rented VMs and Instant keep today's path unchanged.

Why not change the machine service: Stop would then need a new keep-files mode on the machine and
a new preservation proof on the control plane; the sleep path already provides both and is live.
It also avoids `packages/vm-agent/internal/machine`, which PR #3371 is changing.

Own Linux machines get the same change: they share the machine service, routes and
`slotManager.remove`; only the launcher differs.

### Other callers that end a running own-machine workspace (coordinator question 2)

- Completed task (`cleanupTerminalTaskResources`): already queues a sleep (`queueWorkspaceSessionSleep`,
  `sleepAfterMs: 0`) and never stops. No leak.
- Failed task: `preserveFailedTaskWork` takes it over when there is work to keep. No leak in that case.
- Cancelled task, and failures that reach `cleanupTaskRun` (stuck-task sweep, TaskRunner failures,
  SAM's stop of a subtask): `cleanupTaskRun` called `stopWorkspaceOnNode`, marked the workspace
  `stopped` and scheduled an ordinary automatic deletion, which the queue defers for want of a sleep
  save (`node-lifecycle-workspace-deletion.ts`, "Automatic deletion requires verified preservation")
  and on an own machine finally dead-letters. Leak: fixed here.
- Orphan sweep (`sweepOrphanedWorkspaces`): same stop. It only reaches workspaces still running after
  their task ended that no other owner took, so rare; it is a cron loop whose re-selection and sleep
  budget need their own analysis (rule 47). Deferred to
  `tasks/backlog/2026-12-30-own-machine-orphan-sweep-sleeps.md`.

## Implementation Checklist

- [x] Extract the chat Sleep route's refusal mapping into a shared helper
      (`services/session-sleep-refusal.ts`); the chat Sleep route uses it (same messages)
- [x] One decision point, `services/own-machine-workspace-stop.ts`: `workspaceEndsBySleep(node)`,
      `stopOwnMachineWorkspaceBySleep` (sleep now, refusals with the delete hint) and
      `queueOwnMachineWorkspaceSleep` (background)
- [x] Stop route calls it for `user-owned` nodes before any stop claim, records `workspace.stopped`
- [x] `cleanupTaskRun` calls it for running own-machine workspaces: sleeps now when a stop must be
      acknowledged, otherwise queues the sleep; with no resumable agent session it keeps the stop
- [x] Tests, route (`tests/integration/own-machine-stop.test.ts`, combined app, real SQL, real
      NodeLifecycle sleep; node class from the node row):
  - [x] own machine: save requested, node stop once, workspace and agent session `sleeping`,
        automatic deletion queued with `retryAfterMs: 0`, `loadRecoveryContext` accepts the chat
  - [ ] ~~`automaticDeletionPreservationExpiresAt` non-null~~: the shared sleep fixture fakes the
        snapshot completion and writes no `cleanup_identity_json`, so this cannot be asserted
        here. It belongs to the sleep path itself, unchanged and live on the Mac
  - [x] own machine: no agent session → 409 with the delete hint, nothing stopped on the node
  - [x] own machine: hung save (`hibernate_timeout`) → 409 with the delete hint, never `stopped`
  - [x] own machine: `creating` / `stopped` / `error` → 409 with the delete hint, no node call
  - [x] rented VM control: `{status:'stopping'}`, no save, node stop with the eviction generation
  - [x] proven discriminating: branch disabled → the 6 own-machine tests red; branch forced on
        every node → only the VM control red
- [x] Tests, cleanup (`tests/unit/services/task-cleanup-own-machine.test.ts`, real SQL and real
      sleep queue): sleep queued and no stop; acknowledged stop sleeps now; no agent session keeps
      the stop; VM control stops. Disabled → 2 red, forced on → VM control red
- [x] Docs: `apps/www/src/content/docs/docs/guides/own-machines.md`
- [x] Backlog: orphan sweep; chats already stopped before this change
      (`tasks/backlog/2026-12-30-own-machine-stopped-chats-before-fix.md`)

## Web (coordinator question 4)

No change. After Stop both pages set `stopping` at once and show `sleeping` on the next refresh
(Node page polls every 10 s). A sleeping workspace card offers only Delete. A refusal reaches the
person as the toast (Node page) or the error banner (Workspace page) with the route's message.

## References

- `.claude/rules/58-terminal-verdicts-must-match-the-resumer.md`
- `.claude/rules/61-guards-must-cover-every-runtime.md`
- `.claude/rules/74-proxy-signals-must-match-the-condition.md`
- `.claude/rules/51-server-side-node-class-gates.md`
