# PR #1980 review-fix evidence — 2026-09-14

Focused evidence for the final CodeRabbit follow-up on the evicted/stopped WorkspaceCard Start action.

Generated with:

```bash
pnpm --filter @simple-agent-manager/web exec playwright test tests/playwright/native-hardware-display.spec.ts --config=playwright.native-hardware.config.ts --grep "workspace-card (normal|long)"
```

Result: 5 passed, 1 skipped by the existing 320px long-scenario matrix.

Screenshots:

- [`workspace-card-evicted-start-mobile.png`](https://github.com/raphaeltm/simple-agent-manager/blob/472c847c786a1d11d85ea1be847a86a589e9d48c/tasks/evidence/2026-09-14-pr1980-review-fixes/workspace-card-evicted-start-mobile.png) — iPhone SE 375x667
- [`workspace-card-evicted-start-desktop.png`](https://github.com/raphaeltm/simple-agent-manager/blob/472c847c786a1d11d85ea1be847a86a589e9d48c/tasks/evidence/2026-09-14-pr1980-review-fixes/workspace-card-evicted-start-desktop.png) — Desktop 1280x800
- [`workspace-card-evicted-start-320.png`](https://github.com/raphaeltm/simple-agent-manager/blob/472c847c786a1d11d85ea1be847a86a589e9d48c/tasks/evidence/2026-09-14-pr1980-review-fixes/workspace-card-evicted-start-320.png) — Narrow 320x667
