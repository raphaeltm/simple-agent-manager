# Chat shows "Agent went quiet" when agent output arrives after the turn ended

## Problem

In project chat the browser marks the agent as working whenever an agent message arrives
(`onMessage` and `onMessageAppend` in
`apps/web/src/components/project-message-view/useSessionLifecycle.ts` set `responding` and arm
`useActivityVerifyTimer`). The only events that clear it are a `session.activity` idle push or
`session.agent_completed`.

The VM agent reports `idle` at the end of a turn straight away
(`session_host_prompt.go`, `reportActivity("idle")`), but sends chat messages through its outbox,
which flushes later and in batches. When the last agent messages reach the browser after the idle
push, the browser goes back to "working" with nothing to end it. The verify read then finds the
server idle and shows the stale notice "Agent went quiet — no confirmed activity", although the
turn ended normally.

## Context

Seen on staging2 on 2026-12-28 while verifying PR #3351 (VM agent restart keeps chats going). It
happened after a turn that continued after an agent restart (the outbox replays saved rows when the
agent starts) and after the first turn following a wake. Ordinary turns before any restart ended
cleanly. The browser kept a Stop button for about 25 s after Claude's last message, then showed the
notice. This explanation comes from reading the code; the exact order of the idle push and the
late messages was not recorded on the wire.

## Acceptance Criteria

- [ ] Record, in a test or on staging, the order of the idle push and the last agent message in the
      affected case
- [ ] An agent message that belongs to a turn already reported idle does not put the chat back to
      "working" (for example: compare against the last idle `promptStartedAt`, or treat output as
      working only while the server state says a turn is open)
- [ ] A rendered hook test controls the order (idle push first, then a late agent message) and
      asserts no stale notice and no Stop button. It fails on the current code
- [ ] Control: agent output during a live turn still shows working

## Seen again, 2026-12-29 (staging, PR #3351 head 8e5762f48)

The notice showed after the first turn of a brand-new Claude chat, before any VM agent restart,
and again after the first turn following a wake. So it does not depend on a restart or on the
outbox replaying rows at agent start; an ordinary first turn is enough. This file and
`2026-12-27-quiet-notice-after-normal-turn.md` describe the same defect; whoever fixes it closes
both.
