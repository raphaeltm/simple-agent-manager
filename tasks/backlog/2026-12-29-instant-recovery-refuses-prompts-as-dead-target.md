# A message sent while an Instant chat recovers is refused as a dead target

## Problem

When an Instant container ends unexpectedly, or a slow request is taken for a lost one, the chat goes
to `recovery` and is meant to come back on the next request. A message sent through durable delivery
in that state is refused for good instead: the delivery fails with `dead_target`, nothing wakes the
container, and the person's message gets no answer.

## Context

Seen twice on staging2 on 2026-12-29 while testing PR #3348, which does not change either file below.

- After a container was ended on purpose: recovery started 03:14:53Z, message accepted (202)
  03:15:13Z, `prompt_delivery_failed` with reason `dead_target` 03:15:14Z. No answer in two minutes.
- After a false recovery from a slow sleep request (see
  `2026-07-21-instant-container-request-timeout-cancellation.md`): message sent 03:09:04Z, same
  refusal 03:09:05Z.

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
