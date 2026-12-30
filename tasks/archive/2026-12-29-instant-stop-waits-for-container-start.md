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
- A start that succeeds is recorded (`restoring`) under the same lock, so a teardown that comes next
  is not overwritten by it.
- The signals of the chat's stop neither start nor recover a container
  (`noWakeContainer`, `recoverContainerOnTimeout: false` in `signalAgentStopBestEffort`,
  `chat-stop.ts`).

- One second after its container was destroyed, the object of an ended chat is unloaded
  (`unloadAfterDestroy`, `vm-agent-container.ts`). See "An empty machine took the slot again".
  - The second is a timer that `waitUntil` holds, so the answer to the stop leaves first.
  - The end is stored before the unload. The alarm and the teardown share that one write
    (`storeRequestedEnd`), and the unload waits for an alarm that still runs.
  - The stored state is read again right before the unload. A chat that started again is not unloaded.
- The alarm of an ended chat stores the end and sets no further alarm (`alarm`), because an alarm
  would load the object again.
- The end of a container does not replace the error of a launch that failed (`persistRuntimeEnded`).
- When the unload ends a request whose caller still waits, the caller does not call the object of the
  ended chat again to note the end of its work (`markVmAgentContainerActiveWorkEnded`).

A recovery that nobody ends runs as before, and so does the alarm of every chat that did not end.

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
- [x] After the end of a container, a chat that ended sets no further alarm, stores the end, and tries
      again if that fails (both test files). A chat that did not end keeps the library's alarm
      (`vm-agent-container-bootstrap-sdk.test.ts`)
- [x] The object is unloaded after the answer and after the end is stored, not while an alarm runs, and
      not when the chat started again in that second (same file, with a controlled order)
- [x] A failed launch keeps its error when its container ends (`instant-lifecycle-real-sql.test.ts`)
- [ ] The final commit measured on the test installation: not yet when this record was written. The
      result is in the pull request, which is not merged without it

## Measured again (test installation, 2026-12-29)

The agent process was frozen in each run. These runs used commit `44f5aad66`, which did not unload
the object.

| What was ended                                             | Answer                      | Container gone |
| ---------------------------------------------------------- | --------------------------- | -------------- |
| Stop, before a recovery began (the case measured above)    | after 19 s                  | after 21 s     |
| Delete on the machine page, during a recovery's start (2x) | page says deleted after 8 s | after 5 to 9 s |
| Delete through the API, during a recovery's start          | after 5 s                   | after 4 s      |

The chat page offers no stop during a recovery, only "Sleep session".

## An empty machine took the slot again

Six chats were then stopped through the API while a recovery's start was waiting for the frozen
process: two on commit `25153b5c7`, four on a build that also ended all waiting requests. Every stop
was answered after 8 to 9 s and the chat's own machine was gone after 5 to 9 s. Then:

| Free slots after the stop | Chats | What happened                                        |
| ------------------------- | ----- | ---------------------------------------------------- |
| At least one              | 3     | an empty machine took a slot again after 13 to 18 s  |
| None                      | 3     | Cloudflare had no machine to give, so none came back |

Two of the empty machines stayed 39 and 35.5 minutes, until the next deployment. After two ordinary
stops no machine came back.

**Cause.** Cloudflare gives a container object that stays loaded a machine, also when its container was
just destroyed. The object of such a chat stayed loaded because requests to the frozen process were
still open in it. The logs show three of them for each of four chats, 11 to 68 s old when the container
was destroyed. After an ordinary stop Cloudflare unloads the object by itself.

**A wrong turn.** The last thing in the logs was an extra alarm of the container library, so a build
prevented that alarm (`a045768c8`). It was tested with two chats, and in both an empty machine came
back after 17 s. The alarm was not the cause.

**With the unload** (`d3d53a927`), no machine came back. The numbers are in the pull request.

**Tried and taken out again.** Sending a stopped container no command, and ending from the container's
side the requests that still waited for it. Neither changed anything on the slot.

**A limit that stays.** Any call to the object of an ended chat loads it again, and Cloudflare then
attaches a machine until the object is unloaded, usually for 75 to 90 s. It was seen after sleeping
chats that were archived. Numbers and what to try: idea `01MB1Q01EAJ3H17DG2ERV2MFJ7`.

## Post-mortem

**What broke.** Ending a chat could not end its container while SAM was trying to bring it back.

**Class of bug.** A request to end something waits in the same queue as the work it should end.

**Why it was not caught.** Tests replaced the container library's start with one that finishes at
once, so no test had a start that waits for a container that does not answer.

**Prevention.** A start in the tests now waits for a stand-in container that hangs, like the library.
The tests of the start's wait, the alarm and the unload run the library itself. They cannot show that
Cloudflare attaches a machine to a loaded object. Only the test installation shows that, so the slot is
watched there after each stop.
