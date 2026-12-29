# A message sent while an Instant chat recovers is refused as a dead target

> **Status 2026-12-29:** the refused message is fixed by PR #3362
> (`tasks/archive/2026-12-29-instant-recovery-message-delivery.md`). Still open: the last section, a
> recovered chat that is stopped keeps its container slot for minutes.

## Problem

When an Instant container ends unexpectedly, or a slow request is taken for a lost one, the chat goes
to `recovery` and is meant to come back on the next request. A message sent through durable delivery
in that state is refused for good instead: the delivery fails with `dead_target`, nothing wakes the
container, and the person's message gets no answer.

## Context

Seen three times on staging2 on 2026-12-29 while testing PR #3348, which does not change either file below.

- After a container was ended on purpose: recovery started 03:14:53Z, message accepted (202)
  03:15:13Z, `prompt_delivery_failed` with reason `dead_target` 03:15:14Z. No answer in two minutes.
- After a false recovery from a slow sleep request (see
  `2026-07-21-instant-container-request-timeout-cancellation.md`): message sent 03:09:04Z, same
  refusal 03:09:05Z.
- After a container was ended on purpose, again on PR #3348's build: recovery started 05:55:02Z, message
  accepted (202) 05:55:59Z, refused as `dead_target` 05:56:00Z. The container was started again only at
  06:10:51Z. Calling the resume route instead brought another such chat back in 11 s, and its next message
  was answered.
- The first of those chats went into recovery a second time at 06:14:26Z with trigger `error`
  (`container_error`), three minutes after it had recovered. Cause unknown. An older agent of the same chat
  called SAM 8 s later and was refused, so its container was probably still running.

Cause, from reading the code:

- The write that starts a recovery sets the node to `health_status = 'unhealthy'`
  (`apps/api/src/durable-objects/vm-agent-container-recovery.ts`, line 221).
- `resolveVmPromptDeliveryTarget` (`apps/api/src/services/vm-prompt-delivery-target.ts`) answers
  `dead_target` for any unhealthy node unless the snapshot says the container is asleep. That check
  runs before the list of wakeable statuses, which does include `recovery`, so an Instant chat in
  recovery never reaches it.

`.claude/rules/58` forbids this: a marker that the recovery path itself writes is not evidence that
the runtime is gone. The 2026-09-28 fix covered `sleeping` only.

## Acceptance criteria

- [ ] A message to an Instant chat in `recovery` wakes it or waits for it, and is answered once.
- [ ] A test runs the real write that starts a recovery, then the real delivery check, on a real SQL
      engine. It fails on today's code.
- [ ] Control: a deleted, stopped or failed Instant runtime is still refused at once.
- [ ] Control: an unhealthy rented VM is still refused as it is today.
- [ ] The wait is bounded: a recovery that never finishes ends in an error the person can see.

## Reproduced

On main's code at `32ac6138e` (Workers test pool, real D1): a chat on a healthy Instant node resolves; after `persistRuntimeRecovering` runs for it, `resolveVmPromptDeliveryTarget` answers `failed` / `dead_target`.

## A recovered chat that is then stopped keeps its container slot for minutes

Found on staging2 on 2026-12-29 while testing PR #3348. A chat went to recovery, its container was
started again by a request already on its way, and the chat was then stopped and its workspace deleted.

| Build                  | Stopped (UTC)  | Calls still open on the container's Durable Object afterwards |
| ---------------------- | -------------- | ------------------------------------------------------------- |
| PR #3348 (`52f7be270`) | 04:28:14       | a call 903 s and an alarm 955 s, both cancelled               |
| main (`32ac6138e`)     | 04:12:01       | a call 800 s and an alarm 789 s, both cancelled               |
| main (`32ac6138e`)     | about 04:13:51 | a call 677 s                                                  |

- On the PR build the slots were counted: the container had stopped, but the slot stayed taken until
  between 04:44:28Z and 04:44:41Z, about 16 minutes, and then freed without help. Other stopped chats
  that were timed freed theirs in about 2 minutes.
- On main the slots were not counted. The two main calls ended around 04:25Z, close to the next deploy,
  so their full length may be longer.
- Four ordinary stopped chats (two on each build), and one stopped mid-turn without going to recovery,
  left no such call open.
- staging2 allows 3 containers at once, so one such chat takes a third of the room for new Instant chats.

In plain words: one such chat blocks a container slot for about 16 minutes after it is stopped, so a new
Instant chat can be refused with "Maximum number of running container instances exceeded" although nobody
is using that container.

Open questions:

- [ ] Cause: which call and which alarm stay open after a recovered chat is stopped, and why?
- [ ] Cost: are those 15 minutes of open call and alarm billed Durable Object time? Answer it from the
      billed duration metric (`.claude/rules/76`), not from the wall times above.
- [ ] A chat that went to recovery and is then stopped frees its slot as fast as any other stopped chat.
