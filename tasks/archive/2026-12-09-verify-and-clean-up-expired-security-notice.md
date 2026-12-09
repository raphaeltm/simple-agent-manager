# Verify the security advisory pin expired, then remove the advisory-specific notice code

## Problem

The setup-takeover advisory is pinned on the blog and announced by a homepage notice until
2026-12-09 (`pinnedUntil` in `apps/www/src/content/blog/security-advisory-setup-takeover.md`,
PR #3013). Expiry relies on the daily scheduled run of `.github/workflows/deploy-www.yml`
(04:17 UTC). A failed scheduled run raises no alert, so the expiry must be checked on the live site.
After expiry the advisory-specific code is dormant and should be removed (no dead code).

## Context

Follow-up from the task-completion review of #3013 (findings M1, M2, L3). A SAM scheduled session
on 2026-12-09 is meant to pick this up.

## Checklist

- [x] After 2026-12-09 04:17 UTC, confirm the latest scheduled `deploy-www.yml` run succeeded
- [x] Confirm https://www.simple-agent-manager.org/ has no `.fh-notice` and /blog/ has no `.pinned-card`, with the advisory in date order. If either still shows, find out why the rebuild did not run and fix it; tell Raphaël via the inbox
- [x] Remove `apps/www/src/components/factory/SecurityNotice.astro` and its use in `FactoryHero.astro`
- [x] Remove `pinned` / `pinnedUntil` from the advisory frontmatter
- [x] Remove `apps/www/tests/playwright/advisory-pin.ts` and the advisory-specific tests in `blog-index.spec.ts` and `homepage.spec.ts`. Keep generic pin coverage (`tests/blog-pin.test.ts`)
- [x] Decide on the daily cron in `deploy-www.yml`: keep it for future `pinnedUntil` uses (cheap) or remove it with its docs in `apps/www/AGENTS.md` and `src/content/CLAUDE.md`
- [x] Update `apps/www/AGENTS.md` (drop the `SecurityNotice.astro` row)

## Acceptance criteria

- The live homepage and blog show no advisory notice or pin.
- No code or test refers to the advisory pin.
- www lint, typecheck, unit and browser tests pass.

## Notes

- 2026-12-09 06:35 UTC live check: homepage has no `.fh-notice`; /blog/ has no `.pinned-card`
  element (the class exists only in CSS) and the advisory sits in date order (2026-11-15).
  The expiry went live through the push-triggered deploy-www run at 00:21 UTC (run 48195308518),
  not the scheduled run: GitHub has been starting the 04:17 cron 1-11 hours late (Dec 4-8 runs
  started 05:13-15:29 UTC), and today's had not fired yet. The latest scheduled run (Dec 8) succeeded.
- Cron decision: keep it. `pinned` / `pinnedUntil` remain a documented generic blog feature, the
  run is cheap, and docs now say GitHub may start it hours late.
- Generic pin coverage kept: `tests/blog-pin.test.ts`, the `pinned-card--security` styling and
  `--color-warning-ink`. The blog browser test now asserts plain newest-first order.
