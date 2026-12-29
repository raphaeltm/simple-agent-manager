# Ending an Instant chat waits for a container start that never finishes

## Problem

An Instant chat whose container stopped answering kept its container slot long after its owner ended
it. The first report said about 16 minutes. An installation has few slots (3 on the test
installation), so other chats then find no free container.

## Measured (test installation, 2026-12-29, before the fix)

The agent process in the container was frozen, and the owner ended the chat through the API.

| Time after the request | What happened                                                             |
| ---------------------- | ------------------------------------------------------------------------- |
| 6 s                    | the stop's own signal got no answer, and SAM started a recovery           |
| 300 s                  | still no answer; the test client gave up                                  |
| 536 s                  | the first start attempt ended: it had waited 530 s for the frozen process |
| 813 s                  | the slot was still taken                                                  |
| 1370 s (22 min 50 s)   | the container ended, 34 s after the test let the agent run again          |

A second stop and a delete, sent after 14 minutes, were not answered within 90 s either. SAM did not
free the slot by itself in that time. How long it would have taken alone is not known.

While another fix was being tested, two of 18 chat starts found no free container, because earlier
test chats still held all three. That is the same fault from the user's side.

These are times a slot was taken. They are not a statement about cost.

## Cause

A recovery starts the container under the container object's lifecycle lock
(`withLifecycleLock`, `vm-agent-container.ts`). `startAndWaitForPorts` of the container library does
not start a container again that is still there. It only asks its port until it answers, and it counts
tries, not time: a process that accepts connections and never answers costs it about 530 s. Stop and
delete need the same lock, so they waited for all of it, and then for the next attempt.

The stop signal that a stop sends first made it worse: its own timeout started a recovery of the
container that the stop was about to remove.

## Change

- Destroying the container, which every way to end a chat does, ends the start in progress before it
  waits for the lock (`wakeStart`). The start does not begin again.
- The signals of the chat's stop neither start nor recover a container
  (`noWakeContainer`, `recoverContainerOnTimeout: false` in `signalAgentStopBestEffort`,
  `chat-stop.ts`).

Nothing else changes: a recovery that nobody ends runs as before.

Not covered here:

- The first start of a new chat waits in the same way:
  `tasks/backlog/2026-12-29-instant-first-start-cannot-be-ended.md`
- Stopping a subtask signals its agent on other paths, which can still wait for a recovery:
  `tasks/backlog/2026-12-29-subtask-stop-waits-for-instant-recovery.md`
- SAM never replaces a container that is there but frozen, when nobody ends the chat:
  `tasks/backlog/2026-12-29-instant-recovery-never-replaces-a-frozen-container.md`

## Acceptance Criteria

- [x] Stopping, archiving, or deleting the workspace of a chat in recovery is answered, ends the start
      in progress, and removes the container, through the real routes on SQLite
      (`instant-idle-sleep-wake.test.ts`, "while its container does not answer")
- [x] The container library itself ends its wait when told to
      (`vm-agent-container-bootstrap-sdk.test.ts`)
- [x] A stop signal without an answer starts no recovery (same test file)
- [x] A start that was about to begin when the chat ended does not bring the container back (same file)
- [ ] Measured again on the test installation with the fix

## Post-mortem

**What broke.** Ending a chat could not end its container while SAM was trying to bring it back.

**Class of bug.** A request to end something waits in the same queue as the work it should end.

**Why it was not caught.** Tests replaced the container library's start with one that finishes at
once, so no test had a start that waits for a container that does not answer.

**Prevention.** While the stand-in container hangs, it now ignores the normal end signal, and a start
waits for it like the library. One test runs the library itself.

## Found on staging2 (2026-12-29): a deleted chat could keep a slot

Cloudflare assigns a new, empty machine (container status "stopped") to an object that sends a command
to a container it does not have. That machine holds one of the installation's slots until Cloudflare
lets the object go. Measured on `44f5aad66`: three chats whose start had been refused each got one in
the same second as their `destroyForUser` call; with two live chats beside one such machine, a third
start was refused three times for the limit of 3. `main` has the same calls.

Two ways to get there, both closed in `vm-agent-container.ts`:

- [x] `destroyForUser` destroyed a container that was not running: a slept chat, or one that never
      started. It now does so only when a container runs.
- [x] A start that a delete ended also cleans up after itself (`degradeRecovery` → `this.stop()`), so
      its signal crossed `destroy()`. `stop()` now does nothing while the container is destroyed.
- [x] Tests: `strayCommands` in `instant-idle-sleep-wake.test.ts` (each guard removed once: red)
- [x] The staging proof samples which objects hold a machine for minutes after the delete, not only the
      first "0 in use" (results in the PR)
