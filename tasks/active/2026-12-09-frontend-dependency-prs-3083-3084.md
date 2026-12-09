# Frontend dependency PRs #3083 (react-router 8.5.3) and #3084 (recharts 3.11.3)

SAM task `01M9C2AH4AQAP8QDAN9JEZMZRZ`, dispatched by PR Shepherd. Original Dependabot branches are
preserved: no force push, no replacement PR. Processed serially, #3083 first.

## Problem

Two Dependabot PRs update web runtime dependencies. Initial CI passed on both; local specialist
review, a task-completion check, a best-effort CodeRabbit request, staging user-flow proof and
desktop/mobile screenshots are still owed before either can merge.

## Research Findings

### #3083 react-router 8.5.1 -> 8.5.3

- Diff: catalog pin in `pnpm-workspace.yaml` and lockfile only (plus a `deprecated` notice on the
  existing `glob@13.0.6` metadata, no version change). Consumers: `apps/web`, `packages/ui` stories.
- SAM uses declarative mode: `<BrowserRouter>` in `apps/web/src/App.tsx`, not `createBrowserRouter`
  / `RouterProvider`. No `useBlocker`, no route patterns with optional `?` segments, no `<Link download>`
  (the image viewer uses a plain `<a download>`). `matchPath` is used in
  `apps/web/src/lib/project-route-prefetch.ts` with fixed patterns.
- Upstream 8.5.2 and 8.5.3 (CHANGELOG v8.5.2/v8.5.3) are patch fixes, mostly in Data/Framework/RSC mode.
  Declarative-relevant: `matchPath` optional-marker cap (12; SAM uses none), `<Link download>` handling,
  path/URL validation in `href()`/`generatePath()` (SAM's `generatePath` is its own onboarding helper).
- Risk surfaces to exercise: authenticated project/chat deep links, in-app navigation,
  back/forward, unknown route / error path.

### #3084 recharts 3.10.1 -> 3.11.3

- Diff: `apps/web/package.json` pin and lockfile. Lock drift beyond recharts: `@reduxjs/toolkit`
  2.12.0 -> 2.16.0, `immer` 11.1.15 -> 11.2.14 (also used by `@xyflow/react` and `zustand`),
  `react-redux` 9.3.0 -> 9.3.1, `victory-vendor` 37 -> 38, d3 duplicates collapsed to the newer
  patch versions, `use-sync-external-store` 1.7.0 added. Incidental Dependabot re-resolution:
  `undici` 6.29.1 -> 6.29.2 under `@ai-sdk/provider-utils@4.0.66` and `node-gyp`, `tinyrainbow`
  3.2.0 -> 3.2.1 under `@vitest/coverage-v8` (patch only).
- Callers (admin only): `pages/AdminCosts.tsx`, `pages/admin-analytics/{DauChart,AIUsageChart,
  FeatureAdoptionChart,WebsiteTraffic}.tsx`. Components: Area/AreaChart, Bar/BarChart, Cell,
  CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis. Colors come from `chartTokens.ts`.
- Upstream 3.11.0 adds themes and many fixes (Tooltip touch/visibility, Bar tooltip color,
  ResponsiveContainer/useElementOffset measurement, a11y arrow keys). Risk: chart sizing, tooltip
  colours, default styles changing under the new theme system.
- Existing coverage: unit `admin-analytics-charts.test.tsx`, `WebsiteTraffic.test.tsx`,
  `pages/admin-costs.test.tsx`; Playwright `admin-analytics-audit.spec.ts`,
  `admin-health-cost-audit.spec.ts`.

## Implementation Checklist

### #3083
- [x] Frozen install, web build + typecheck, full web unit suite (442 files / 5644 tests PASS)
- [x] Router-focused Playwright audit, desktop + mobile, screenshots reviewed (4/4 PASS)
- [x] Local review: ui-ux-specialist PASS + task-completion-validator WARN (owed evidence/staging only)
- [x] Bring branch up to date with main by normal merge (d79e9b33a, no force push)
- [x] CodeRabbit requested once: label run 48200848435 startup_failure, dispatch 48200952449 HTTP 401 -> best-effort ended
- [ ] Staging: deep links, navigation, back/forward, 404 path; lease released
- [ ] Full CI green on final head; evidence posted to PR; merge in release order; observe automatic release

### #3084
- [x] Frozen install, web build + typecheck, full web unit suite (442 files / 5644 tests PASS)
- [x] Chart Playwright audit with heavy data, desktop + mobile, tooltip/tap/keyboard/resize, screenshots reviewed; identical audit on main 3.10.1 baseline
- [x] Immer consumer smoke: workflow-runs-audit (xyflow graph) 36/36 PASS
- [x] Local review: ui-ux-specialist PASS + task-completion-validator WARN (owed evidence/staging only)
- [ ] Bring branch up to date with main by normal merge if needed
- [ ] CodeRabbit requested once; outcome recorded
- [ ] Staging: admin analytics + costs charts render and tooltips work; lease released
- [ ] Full CI green on final head; evidence posted; merge in release order; observe automatic release

## Acceptance Criteria

- Each PR has a Specialist Review Evidence table, screenshot evidence and staging evidence in a PR comment/body.
- No regression in routing (deep link, back/forward, 404) or charts (render, sizing, tooltip, heavy data).
- Merges respect the shepherd's one-runtime-merge-at-a-time release order; merged vs shipped reported honestly.

## Notes

- Evidence images and the scratch audit specs (`.ts.txt`) are in `tasks/evidence/2026-12-09-deps-3083-3084/`.
- #3084 fixes a SAM-visible bug: on recharts 3.10.1 the Admin Costs "Cost by Model" tooltip showed the
  first row's cost when `shortModel()` labels repeat; 3.11.3 shows the hovered row (upstream #8318).
- #3084: after a touch tap 3.10.1 drew a focus ring round the chart; 3.11.3 does not. Keyboard
  `:focus-visible` (2px solid) and arrow-key tooltip navigation are unchanged on both versions.
- Pre-existing on main, not caused by either bump: grey Recharts default hover band on the cost-by-model
  bar chart, clipped mobile Y-axis labels on cost/usage charts, bare "Session not found" with no recovery
  action on a missing chat session.
- Playwright's output folder is wiped on every run; copy screenshots out before running another spec.
