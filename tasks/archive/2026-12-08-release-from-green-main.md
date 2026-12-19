# Cut releases from green main, not from a production deploy

## Problem

`release.yml` tags "the latest successful production deploy": it reads GitHub deployment records
written by `deploy.yml` ("Record successful production deployment"). Raphaël decided on 2026-12-08
to move production deploys out of GitHub Actions now and to update production by hand through the
installer's installation service, which installs only the latest release
(`apps/installer/src/maintenance-jobs.ts`, `/update-preview`). Once `deploy.yml` stops deploying,
no deployment record is written and no release is ever cut again: the installation would have
nothing to update to.

The dependency has already stalled releases once. From 2026-11-24 to 2026-12-08 every production
run ended failed at a runner-side health check, no record was written, and the newest release
stayed `v2026.11.24`, which predates the installer's takeover support.

Raphaël, 2026-12-08 (inbox): "Yes, move production deploys now". The question he answered listed
this change as the first thing that answer starts. Decision record: idea `01M98WWPM916ASM0TM1J09TFS8`.

## Research findings

1. `release.yml` "Find latest successful production deploy SHA" pages
   `deployments?environment=production`, keeps records whose payload names `deploy.yml`, and takes
   the first whose latest status is `success`. Nothing else in the workflow depends on the deploy:
   the tag, notes, artifact and mark-latest steps only need a commit.
2. `deploy.yml` deploys main's tip only after that commit's own `CI` push run succeeded
   (`workflow_run` on `CI`). "Green main" is therefore the same bar the deploy already used, minus
   the deploy itself.
3. The Actions API lists workflow runs by creation time, and a re-run keeps its place, so the
   first successful run in the list is not necessarily the newest commit. Position on main has to
   decide.
4. The installation service refuses an update that is not strictly ahead of what is installed
   (`source-policy.ts`: `ahead`, `behind_by == 0`). A release must never precede or repeat the
   last one.
5. Today a run with no new deploy would tag the same commit again under the next day's name
   (the tag step only looks at today's tag names). Not observed in practice, but the new source
   makes "nothing new" common on quiet days, so it must be an explicit skip.
6. A `workflow_dispatch` from another ref runs that ref's copy of the workflow with
   `contents: write`. There is no dry run today, so the change cannot be exercised before merge
   without creating a real public release.
7. Tests: `scripts/quality/deploy-safety.test.ts` asserts strings of the old step and runs the
   tag and release steps against a real git fixture with a stubbed `gh`.
8. Docs naming the old source: `CLAUDE.md` (two places). Public guides describe releases without
   saying what one is.

## Implementation checklist

- [x] `release.yml`: "Find the release commit" selects, among the last N successful `CI` push runs
      on main (N = `RELEASE_CI_RUN_LOOKBACK`, default 30, 1 to 100), the commit closest to main's
      tip that is on main
- [x] Skip when the last release already covers that commit; skip with a warning when the commit
      does not contain the last release
- [x] `dry_run` dispatch input: reports commit and tag, creates nothing; a dispatch from a ref
      other than main must be a dry run
- [x] Permissions: `actions: read` replaces `deployments: read`
- [x] Tests: `scripts/quality/release-commit-selection.test.ts` runs the real step against a git
      fixture; `deploy-safety.test.ts` string test updated
- [x] Docs: `CLAUDE.md`, `guides/self-hosting.mdx`, `guides/installer.mdx`
- [x] Dry-run dispatch from the branch, evidence in the PR

## Acceptance criteria

- [x] The green commit closest to main's tip is chosen whatever order the API returns (test)
- [x] A green run for a commit off main, unknown, or malformed is ignored (test)
- [x] No release when nothing is green, when the last release already covers the commit, or when
      the commit does not contain the last release (tests)
- [x] An unreadable CI run list fails the step instead of skipping (test)
- [x] A non-main dispatch without `dry_run` is refused; with it, nothing is created (tests)
- [x] A dry-run dispatch from the branch names a commit on main with a successful CI run (manual:
      run 48052531165 chose `283e73338`, main's tip, and tag `v2026.12.08`; nothing was created)

## Review outcomes (2026-12-08)

- security-auditor: no CRITICAL/HIGH. Fixed: the "previous release" is now the newest published
  CalVer release (drafts, pre-releases and other tag names are ignored; this repository publishes
  toolchain and runtime pre-releases), computed once and passed to the notes step; a previous
  release whose tag is missing locally fails the step instead of bypassing the forward-only check;
  the candidate loop reads lines instead of word-splitting. Deferred (MEDIUM, parity with
  `deploy.yml`, not a regression): a green docs-only commit on top of a red commit can be
  released because path-filtered suites are skipped. Tracked as idea
  `01M9AQX2WD0YCGC6MTHQKJZW5S`.
- doc-sync-validator: no HIGH/MEDIUM. Fixed a stale comment in
  `scripts/deploy/validate-production-dispatch.ts`, the present-tense sentence in
  `guides/recent-product-changes.md`, "tagged daily as `vYYYY.MM.DD`", and reverted unrelated
  formatter changes.
- task-completion-validator: pass.

## Post-merge verification (not an acceptance criterion of the PR)

The real path only runs on main. After merge, the task that owns the PR (SAM task
`01M98WFM7MG0A28K1EZTMDNP9C`) dispatches `release.yml` on main and confirms that a release newer
than `v2026.11.24` exists, points at a green main commit, declares the installer's `adoption`
capability, and becomes latest. A failure is fixed through a follow-up PR.

## Change in meaning, stated plainly

Before: a release was a commit that had deployed successfully to the maintainer's production.
After: a release is a commit that passed main's full CI. It has not necessarily been deployed
anywhere. This is inherent in installing production from releases; staging deploys of every
branch remain the place where a change is exercised before merge.

## References

- Ideas `01M98WWPM916ASM0TM1J09TFS8` (plan and decisions), `01M86SF2WQ4XJRTEG93SB1SHE1`
- `.claude/rules/62-tests-must-observe-the-real-trigger.md`, `74-proxy-signals-must-match-the-condition.md`
