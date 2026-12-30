# Workspace header: title crowded out on narrow and long-title layouts

## Problem

On the workspace page header:

- At 375px wide, the workspace title shrinks to a single letter ("T") beside the Running badge.
- At 1280px with a long workspace title, the "Worktree: primary" control wraps onto two lines and
  crowds the header.

## Context

Found on 2026-12-30 by the UI/UX review of PR #3408 (own-machine Stop). The review was looking at
Playwright screenshots of the workspace page (`apps/web/tests/playwright/own-machine-stop-audit.spec.ts`,
mock data with a 200+ character name). The problem is in the existing header layout
(`apps/web/src/pages/workspace/WorkspaceHeader.tsx`, `apps/web/src/components/WorktreeSelector.tsx`).
PR #3408 does not change this layout.

## Acceptance Criteria

- [ ] At 375x667 the workspace title stays readable (at least a few words, wrapping or clamped with
      `line-clamp` + `break-words`), and the status badge and header controls stay usable.
- [ ] At 1280x800 with a 200+ character title, the worktree control stays on one line and the title
      gives way instead.
- [ ] A Playwright audit at both viewports asserts the title's measured width and the worktree
      control's height, and calls `assertNoOverflow`.
