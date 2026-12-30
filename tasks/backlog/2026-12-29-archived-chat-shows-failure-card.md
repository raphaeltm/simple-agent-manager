# Archived chat shows a "Failed" card

## Problem

When a user archives a chat whose task was still open, the chat header shows a red
"Failed / Retryable — The task failed for a reason SAM could not automatically classify"
card. Nothing failed: the user archived it.

`FloatingHeader.tsx` (`apps/web/src/components/project-message-view/`) renders `FailureCard`
whenever `taskEmbed.errorMessage` is set. Archiving cancels the task and stores the reason
("Archived by user") in `errorMessage`, so `classifyFailure` gets that text, returns an unknown
category, and the card says the task failed.

## Context

Found 2026-12-29 while recording staging evidence for PR #3351 (VM agent restart restore).
Both test chats had been archived by cleanup. Their tasks were `cancelled`, never `failed`. This
happens on main and the PR does not change it.

## Acceptance Criteria

- [ ] A chat whose task was cancelled by archiving shows no failure card (or shows a neutral
      "Archived" state), on mobile and desktop
- [ ] A genuinely failed task still shows the failure card (control)
- [ ] The decision keys on the task status or a structured reason, not on matching the
      message text
- [ ] Component test covering both the archived case and the failed control, proven
      discriminating
