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

- Completed task (`cleanupTerminalTaskResources`): already queues a sleep and never stops.
- Failed task with work: `preserveFailedTaskWork` takes it over.
- Background paths that still stop: `cleanupTaskRun` (cancel, stuck-task sweep, failure cleanup,
  subtask stop), TaskRunner `cleanupOnFailure`, the orphan sweep, and the ProjectData timeouts.
  A first cut queued a sleep from `cleanupTaskRun`. Review showed it made cancel worse: the agent
  was no longer stopped at once, and the orphan sweep won against the queued sleep. It also left
  failed chats unsleepable, and it reported a queued sleep that was never scheduled. It was taken
  out of this PR; all background paths are tracked in
  `tasks/backlog/2026-12-30-own-machine-background-workspace-end.md`. Until then, what the person
  sees for those is a stopped chat; **Delete** on its workspace ends it.

## Implementation Checklist

- [x] Extract the chat Sleep route's refusal mapping into a shared helper
      (`services/session-sleep-refusal.ts`); the chat Sleep route uses it (same messages)
- [x] `services/own-machine-workspace-stop.ts`: `workspaceEndsBySleep(node)` and
      `stopOwnMachineWorkspaceBySleep` (sleep now; refusals say what to do instead)
- [x] Stop route calls it for `user-owned` nodes before any stop claim, records `workspace.stopped`
- [x] Designed sleep failures that are not `SessionSleepError` (agent did not end its turn, runtime
      changed, no chat) answer 409 with the hint; unrelated faults stay 500
- [x] Tests, route (`tests/integration/own-machine-stop.test.ts`, combined app, real SQL, real
      NodeLifecycle sleep; node class from the node row):
  - [x] own machine: save taken, node stop once, workspace and agent session `sleeping`,
        automatic deletion queued with `retryAfterMs: 0`, `loadRecoveryContext` accepts the chat
        and `claimSessionSnapshotRecovery` claims the wake
  - [ ] ~~`automaticDeletionPreservationExpiresAt` non-null~~: the shared sleep fixture fakes the
        snapshot completion and writes no `cleanup_identity_json`, so this cannot be asserted
        here. Covered by the unchanged sleep path and the live Mac proof (slot freed, files kept)
  - [x] no agent session, hung save, turn not ended, runtime changed → 409 with the hint, nothing
        stopped; `creating` / `error` / `stopping` / `stopped` → 409 with what to do, no node call
  - [x] unrelated fault → 500
  - [x] review fix: the save request after a successful pause that gets no HTTP answer (network
        failure or abort) → 503 "could not reach your machine" with the hint, not 500. Only that
        request is named: `nodeAgentRequest` reports a fetch with no answer as
        `NodeAgentFetchError` when the caller opts in (`namesTransportFailure`), and only the
        save (`requestSessionSnapshot` for `hibernate`) opts in. Token signing before the request,
        timeouts (`IoTimeoutError`) and every other step keep their own errors, so a TypeError or
        a "fetch failed" message from anything else in the sleep stays a 500 (two controls, red on
        `00e854d5d`, green now). The name survives the NodeLifecycle RPC; the chat Sleep route
        still answers 500 for it. Disabling the naming, or the 503 mapping, turns exactly the two
        503 cases red
  - [x] rented VM control: `{status:'stopping'}`, no save, node stop with the eviction generation
  - [x] proven discriminating: branch disabled → 10 of 11 red (all but the VM control); branch
        forced on every node → only the VM control red
- [x] Docs: `apps/www/src/content/docs/docs/guides/own-machines.md`, `reference/api.md`,
      `guides/creating-workspaces.md`, `.claude/skills/api-reference/SKILL.md`
- [x] Backlog: background paths; chats already stopped before this change
      (`tasks/backlog/2026-12-30-own-machine-stopped-chats-before-fix.md`)

## Web (coordinator question 4)

The first cut changed nothing here. The live run on the Mac showed that was wrong: Stop deletes the
workspace row before it answers, so the workspace page kept polling `GET /api/workspaces/:id`, got a
404 and showed a spinner and then "Workspace not found".

The fix keys on the Stop answer (`status: 'sleeping'` with a `chatSessionId`,
`isStopKeptChatSleeping()` in `apps/web/src/lib/api/workspaces.ts`), not on the machine type. Both UI
callers of the Stop endpoint use it:

- [x] Workspace page (`useWorkspaceCore.handleStop`): opens the chat (`/projects/:id/chat/:sessionId`,
      or the dashboard without a project) and does not read the workspace again; no poll runs while
      Stop is in flight
- [x] Node page (`handleStopWorkspace`): shows the card as sleeping (the row is ended after the
      answer, so it can still be listed for a moment) and says the chat is saved and sleeps
- [x] Review fixes: a refused Stop's message stays on screen while the page polls (a failed read is
      cleared by the next good read, an action's message only by dismissing it); the banner wraps
      and shows on every viewport; the mobile menu closes when Stop is pressed from it; a read that
      started before Stop and fails while Stop is pending shows no error. Tests:
      `workspace-own-machine-stop.test.tsx` (7), `node.test.tsx` (3), Playwright "refused" at 375 and 1280
- Deferred UI review notes (MEDIUM, no wrong state shown): a toast before the chat opens (workspace
  tests have no toast provider), a busy indicator while Stop saves the chat, and the Node page's
  optimistic "stopping" being replaced by the next poll. Kept for part 2.
- [x] Rendered tests: `tests/unit/pages/workspace/workspace-own-machine-stop.test.tsx` (4) and
      `tests/unit/pages/node.test.tsx` (2 new); 3 and 1 of them go red without the fix, controls stay green
- [x] Playwright audit `tests/playwright/own-machine-stop-audit.spec.ts` at 375 and 1280: no workspace
      read and no console error after Stop, chat shown as sleeping; controls keep today's behaviour
- [x] Docs: `own-machines.md` says what each page shows after Stop

- [x] While Stop waits, the reads the workspace page schedules to the machine are paused (ports,
      events, git status, worktrees) and resume at once if Stop is refused; what is on screen stays.
      Tests: per-reader tests in `workspace-own-machine-stop.test.tsx`, resume tests in
      `workspace-own-machine-stop-resume.test.tsx`, `useWorkspacePorts.test.ts`,
      `workspace-machine-read-signal.test.ts`; each guard was removed once and its test went red.
- [x] Live on staging2 tree `a7a82deb7` (this PR's `cf61cd296` with main and #3371): Mac Stop with the
      page open 45 s, Stop refused while the machine service was down, Stop after it came back, wake;
      rented-VM Stops with the page open 45 s and within 3 s of load, fresh open and wake.
- Known limits (follow-ups): a connection token that first arrives during the Stop wait can still
  trigger one reload that reads the machine (same as main; seen once in four early-Stop runs; own
  PR next); one 400 on the token request seen once after an early Stop, not reproduced in three
  captured runs; panels opened by the person during the wait, and an in-flight branch-list read,
  are not paused. Two review findings on the web side move to that PR: a failed poll read after a
  refused Stop replaces its message (and the next good read clears it), and a removed worktree stays
  listed when the refresh after the removal fails.

## References

- `.claude/rules/58-terminal-verdicts-must-match-the-resumer.md`
- `.claude/rules/61-guards-must-cover-every-runtime.md`
- `.claude/rules/74-proxy-signals-must-match-the-condition.md`
- `.claude/rules/51-server-side-node-class-gates.md`
