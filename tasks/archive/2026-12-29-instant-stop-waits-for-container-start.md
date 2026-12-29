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

- Stop and destroy end the start in progress before they wait for the lock (`wakeStart`). The start
  sees it and does not begin again.
- The stop signals of a stop neither start nor recover a container
  (`noWakeContainer`, `recoverContainerOnTimeout: false` in `signalAgentStopBestEffort`,
  `chat-stop.ts`).

Nothing else changes: a recovery that nobody ends runs as before.

## Acceptance Criteria

- [x] Stopping, archiving, or deleting the workspace of a chat in recovery is answered, ends the start
      in progress, and removes the container, through the real routes on SQLite
      (`instant-idle-sleep-wake.test.ts`, "while its container does not answer")
- [x] The container library itself ends its wait when told to
      (`vm-agent-container-bootstrap-sdk.test.ts`)
- [x] A stop signal without an answer starts no recovery
- [ ] Measured again on the test installation with the fix

## Post-mortem

**What broke.** Ending a chat could not end its container while SAM was trying to bring it back.

**Class of bug.** A request to end something waits in the same queue as the work it should end.

**Why it was not caught.** Tests replaced the container library's start with one that finishes at
once. No test had a container that is there and does not answer.

**Prevention.** The stand-in container can now hang, ignores the normal end signal while it does, and
makes a start wait like the library. One test runs the library itself.
