# "Agent went quiet" shows after a normal end of a turn

## Problem

After an agent finishes normally, the chat page sometimes shows "Agent went quiet — no confirmed
activity" next to "Agent idle, ready to sleep". Nothing is wrong. The notice stays until it is
dismissed or the next message.

## Context

Seen on staging on 2026-12-27 in two turns out of three of one chat, while testing own Macs (#3293). It
is not about the machine: the page does it.

The last text of an answer can arrive after the "idle" report. `onMessage` and `onMessageAppend` in
`apps/web/src/components/project-message-view/useSessionLifecycle.ts` then set the activity back to
`responding` and start the check again. A moment later `useActivityVerifyTimer.ts` asks the server,
hears "idle", and `onVerifiedStale` shows the notice.

## Acceptance Criteria

- [ ] Text that arrives after the "idle" report of the same turn does not bring the notice up
- [ ] A test plays that order (idle, then the last text, then the check) and fails without the fix
- [ ] A turn that really stalls (working, then silence, server says idle, no "idle" report) still shows it

## Duplicate

Same defect as `2026-12-28-chat-working-indicator-late-agent-message.md`; fix both together and close both.
