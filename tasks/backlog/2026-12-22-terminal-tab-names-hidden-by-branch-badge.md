# Workspace chat tab names are hidden by the branch badge

> **Reconciliation 2026-12-28:** retitled. #3246 removed terminals and the unread `VITE_*`
> variables, but chat tabs have the same badge
> (`apps/web/src/pages/workspace/useWorkspaceTabs.ts:175`), which still does not shrink
> (`WorkspaceTabStrip.tsx:432-447`). Read "terminal tab" below as "chat tab".

## Problem

On a workspace page, every terminal tab shows a worktree badge (`deriveWorktreeBadge()` in
`apps/web/src/pages/workspace/types.ts`): the branch of the worktree the shell runs in, or the
folder name. Tabs are at most 180px wide (150px on a phone, `WorkspaceTabStrip.tsx`) and the badge
does not shrink, so with an ordinary branch such as `fix/flaky-checkout-tests` the tab's own name
("Terminal 1", or a name the user typed) is cut to nothing. Every shell tab then looks the same;
users have to hover or open the sidebar's Sessions list to tell them apart.

The badge appears even when the workspace has only its primary worktree, where it says nothing
the header does not already say.

This became visible to installer-built installations on 2026-12-21, when terminal tabs were turned
on by default (#3181).

## Context

Found while capturing docs screenshots for the Terminal section of the Creating Workspaces guide
(`apps/web/tests/playwright/docs-screenshots-terminal-tabs.spec.ts`, mocked worktree list as the
VM agent reports it). The docs describe the workaround (hover, or Sessions in the sidebar).

Also noticed: `apps/web/.env.example` lists `VITE_MAX_TERMINAL_SESSIONS`,
`VITE_TAB_SWITCH_ANIMATION_MS` and `VITE_TERMINAL_SCROLLBACK_LINES`, but nothing reads them (the
session cap is a hard-coded 10 in `packages/terminal/src/MultiTerminal.tsx`).

## Acceptance Criteria

- [ ] A chat tab's name stays readable at 375px and 1280px with a long branch name
- [ ] The badge is omitted, or yields space to the name, when it adds no information (single worktree)
- [ ] Playwright audit at both viewports with a long branch name and a renamed tab
- [x] Removed in #3246: The unread `VITE_*` terminal variables are removed from `.env.example` or wired up
