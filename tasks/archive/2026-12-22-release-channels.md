# Release channels: Edge, Daily and Versioned

SAM task 01MAET33AKVQQQ1WE4D9V8VSPJ, idea 01MAET2RD866B3BZCKMSNENV2S. Approved by Raphaël 2026-12-22.

## Problem

An installation service can only update to the newest Daily release (`vYYYY.MM.DD[.N]`). Owners
should choose a channel: Edge (newest green main commit), Daily (unchanged) or Versioned
(`vMAJOR.MINOR.PATCH` cut by hand).

## Research findings

- `apps/installer/src/service/github-read.ts` `latestRelease()`: one git ls-refs POST
  (`ref-prefix refs/tags/v`), keeps `RELEASE_TAG` (CalVer), picks newest. File is 470 lines:
  move release lookup into its own module.
- `apps/installer/src/service/update-flow.ts` `updatePreview()` / `approvedUpdate()`; forward-only
  and protocol checks in `jobs.ts` `checkSource()` -> `source-policy.ts` `verifySource()`, which
  answers `not-forward` for both "older" and "diverged".
- Owner settings pattern: `staging-mode.ts` (own storage key, owner route in `coordinator.ts`,
  section in Settings `owner-page.ts`). A separate storage key avoids racing manifest writes.
- `release.yml`: picks newest main commit with a successful push CI run (lookback list, closest
  to tip). Edge workflow reuses that selection.
- Prebuilt artifacts are content-keyed and read from the latest release, so Edge/Versioned builds
  reuse them when content matches and build the rest themselves. Versioned releases must not be
  marked latest.
- Deployed services send `ref-prefix refs/tags/v` and keep only the CalVer regex: `refs/heads/edge`
  never reaches them; semver tags with a major of at most 3 digits can never match CalVer
  (4-digit year).
- `release-commit-selection.test.ts` runs real workflow steps on a real git fixture; it runs in the
  Validate Deploy Scripts job, whose path filter does not include release workflows (gap).
- Edge cannot fast-forward across a history restart (docs/guides/history-restart.md): fail with a
  clear error and document deleting `edge`.
- Raphaël's reply on ask:01MAE7NM2MFNM5ZCACAC5XFN3P: none (that item is unrelated). Default: any
  installation may opt in to Edge.

## Checklist

- [x] `.github/workflows/edge.yml` (logic inline in the workflow step, tested on a real git fixture) (workflow_run on CI success
      for main push + dispatch; fast-forward only; idempotent; no secrets printed)
- [x] `.github/workflows/cut-version.yml` (logic inline in workflow steps, tested on a real git fixture) (version, optional
      commit defaulting to latest Daily, dry run; refuses CalVer-shaped and non-increasing
      versions; tag + GitHub Release, not latest; re-run safe)
- [x] Installer `release-channels.ts`: channel-aware lookup (Edge/Daily/Versioned), stored channel
      (default Daily), owner route `/update-channel`, Settings section, channel shown in Version pane
- [x] update-flow: channel lookup, same safety checks, "you're ahead of <channel>" message
- [x] Tests: regex discrimination incl. frozen old CalVer regex; channel lookup; channel switch to a
      slower channel never goes backwards; default Daily; workflow scripts on real git fixtures
- [x] CI path filter covers release workflows and scripts
- [x] Docs: installer guide, self-hosting, release process (overview + history-restart)

## Acceptance criteria

- Existing and new installations follow Daily with unchanged behaviour until the owner opts in.
- New ref names never match the Daily regex (test).
- Every channel: forward-only, supported protocol, owner approval.
- Switching to a slower channel shows "ahead" and offers nothing older.
- Edge advances after green main CI and never moves backwards; Cut Version creates vX.Y.Z + release.

## Notes

- Workflow logic stays inline (like release.yml) and is tested by running the real steps
  (`scripts/quality/release-channel-workflows.test.ts`).
- Security review MEDIUM: Edge and Versioned commits must be on GitHub main (`onUpstreamMain`,
  update-flow.ts). Branch/tag rulesets for `edge` and `v*` recommended to Raphaël (repo settings).
- Deploy Installer cannot run from a branch (staging environment branch rule); the staging smoke
  was run locally against the staging account instead.
