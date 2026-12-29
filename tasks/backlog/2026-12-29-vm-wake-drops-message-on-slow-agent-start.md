# A message that wakes a VM chat is dropped when the agent starts slowly

## Problem

A message to a sleeping chat on a VM wakes it. If the agent needs long to start, the message fails for
good, although the wake succeeds. The chat then shows as Active and the person gets no answer. While it
waits, the app says "Waking the agent — your message will be delivered".

`resolveVmPromptDeliveryTarget` (`apps/api/src/services/vm-prompt-delivery-target.ts`) ends a delivery
with `terminal_target` when the agent session's status is `error`. It checks that before
`isVmWakeHandoffPending`, which would hold the message while a wake is still running. During a wake the
status is not final: a failed start attempt sets `error`
(`apps/api/src/services/agent-session-bootstrap.ts`), and the next attempt sets `running` again.

## Context

Seen once on the staging installation on 2026-12-29 (build `f7e93f88c`, pull request #3372, which touches
neither file):

- message accepted with 202 at 13:25:11; workspace restored at 13:26:01
- the agent's network install took 105 s; agent ready at 13:27:58
- delivery failed on its fifth attempt at 13:28:00: "Target agent session is error"
- agent session marked running at 13:28:06

Inferred, not proven: the `error` came from SAM's own wait for the start running out. The row had been
set back to `running` before it was read.

## Acceptance criteria

- [ ] A message that wakes a VM chat is delivered once when the first start attempt fails or times out and
      a later attempt of the same wake succeeds.
- [ ] A wake that really fails still ends the message with a reason, at once.
- [ ] An agent session in `error` with no wake in progress is still refused as today.
- [ ] Tests go through the real delivery resolver and the real start failure path on SQLite.

See also `2026-12-29-accepted-message-fails-without-a-sign.md`.
