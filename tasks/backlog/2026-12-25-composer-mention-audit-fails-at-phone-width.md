# The composer mention audit fails at 375x667

## Problem

`apps/web/tests/playwright/project-chat-composer-audit.spec.ts`, case "mention syntax stays
intact in active composer", fails in the `iPhone SE (375x667)` project. The spec is in
`apps/web/tests/playwright/visual-audit-quarantine.txt`, so CI does not run it and nothing on
`main` shows the failure.

## Context

Found on 2026-12-25 while running the visual audits for inbox v2 slice 3 (PR #3261), which did
not touch the composer. It also fails on `main` at that commit, so the cause is older.

## Acceptance criteria

- [ ] Find whether the mention list or the assertion is wrong at 375 px, with a screenshot.
- [ ] Fix it, and take the spec out of the quarantine list if the rest of it passes.
