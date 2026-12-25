# Composer audit: the provisioning progress test fails on main

## Problem

`apps/web/tests/playwright/project-chat-composer-audit.spec.ts`, test
"restored provisioning session shows staged progress without overflow", fails on `main`.
It waits for the text `Installing dependencies · 3 of 4` and never finds it. The page snapshot
at the failure shows the chat header and a `Reconnecting...` alert, and no provisioning
indicator.

The spec is listed in `apps/web/tests/playwright/visual-audit-quarantine.txt`, so the CI
Playwright job does not run it and nothing reports the failure.

## Context

Found on 2026-12-24 while running the audit specs for Inbox v2 slice 3 (PR #3261).

Reproduced against `main` at `b1aef6166` with that commit's own `apps/web/src` and
`apps/web/tests/playwright`:

```bash
cd apps/web
VITE_API_URL=http://localhost:4173 npx vite build && npx vite preview --port 4173 &
CI=true npx playwright test --project='iPhone 14 (390x844)' \
  tests/playwright/project-chat-composer-audit.spec.ts -g "restored provisioning"
```

It fails the same way in the `Desktop (1280x800)` project of `playwright.audit.config.ts`.
The other 23 tests in the spec pass.

Not investigated: whether the mocks in the spec no longer match what the chat page reads for a
provisioning session (the `Reconnecting...` alert suggests the session's live connection mock
is not answered), or whether `ProvisioningIndicator` itself no longer shows for a restored
session.

## Acceptance Criteria

- [ ] The cause is identified: stale test mocks, or a real regression in the provisioning
      indicator for a restored session
- [ ] If it is a regression, the indicator shows again for a restored provisioning session,
      with a test that fails before the fix
- [ ] If it is the mocks, the test is updated to drive the page the way the app does today
- [ ] The test passes in the `iPhone 14 (390x844)` project
- [ ] Consider removing `project-chat-composer-audit.spec.ts` from the quarantine list once
      the whole spec is green, so a later break is reported
