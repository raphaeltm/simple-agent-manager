# The UI Compliance CI check never sees UI changes

## Problem

The `UI Compliance` check (since 2026-11-15 the "Validate UI checklist evidence" step of the `PR Evidence` job) in `.github/workflows/ci.yml` passes on every pull request without checking
anything. `scripts/ci/check-ui-compliance.mjs` lists changed files with
`git diff --name-only origin/${GITHUB_BASE_REF}...HEAD` and falls back to
`git diff --name-only HEAD~1 HEAD`. The job's `actions/checkout` step uses the default shallow fetch,
so `origin/main` does not exist and `HEAD~1` was never fetched. Both commands fail, the checker gets
an empty file list, and it prints "No UI file changes detected. UI compliance check passed."

So the required UI checklist items are never enforced, even on PRs that change `apps/web/` or
`packages/ui/`.

## Context

Found on 2026-10-23 on draft PR #2413, which changes many `apps/web/` files. CI run 39882787351,
job `UI Compliance`, logged "No UI file changes detected". Run locally with
`GITHUB_BASE_REF=main` against the same PR body, the checker found the UI changes and failed on a
missing checklist phrase.

## Acceptance Criteria

- [x] The job fetches the base branch (for example `fetch-depth: 0`, or an explicit
      `git fetch origin ${{ github.base_ref }}`) so the diff sees the PR's files
- [x] The checker fails, rather than passing, when it cannot list changed files
- [x] A test runs the checker against a repository where the base ref is missing and asserts it
      fails, plus a control where UI files changed and the checklist is complete
- [x] Open PRs that change UI files still pass, or are fixed, once the check works

## 2026-12-15 implementation scope

One CI hygiene PR also addresses ideas 01M9SKAGMDVR0FQK8CW77SFV9C and
01M9AS5K459KHE8QF8WJXECE4Q. Preflight classification: business-logic-change,
docs-sync-change. CI/config only; staging explicitly exempted by the task.
No runtime application behavior or secret handling changes.

### Research and plan

- UI diff currently suppresses missing-base and parent errors; use an exact event-base
  tree diff against the Actions merge checkout, fetched with depth one.
- PR Evidence is waivable and absent from the required merge gate. Put the marker
  guard in the unconditional required Secret Scan job, with live metadata, paginated
  commit reads and a count/head consistency check. Fail on API/listing errors.
- Root lint only invokes workspace lint; add the smoke directory directly. Its
  runtime boundary rules are currently disabled by the test override; exempt smoke
  from that override and from the ratchet's spec exclusion. The reported parse cast
  was fixed on main already; strict smoke lint exposed four non-null assertions.

### Additional acceptance criteria

- [x] Reject all six CI skip directives case-insensitively in PR title/body and every branch commit
- [x] Test title, body, branch commit, pagination, incomplete listing and clean control
- [x] Add commit-message guidance and keep agent context budget passing
- [x] Lint and type-boundary checks cover smoke helpers/specs; fix current violations
- [x] Smoke-only changes select lint and code quality on PRs and main pushes
- [x] Own PR CI demonstrates rejection/recovery and actual changed-file discovery
- [ ] Link both ideas to PR; complete only after merge
- [ ] Confirm main push CI and production deployment after merge

### Verification and review

- Root lint: 23 workspace tasks passed plus direct smoke lint. Focused regression
  suite: 5 files, 64 tests pass (including workflow trigger/concurrency checks).
- Local task-completion/test review and constitution/doc review: PASS after adding
  title/body `edited` triggers in the same concurrency group. Full selected CI is
  intentionally rerun: a narrower edit run could falsely satisfy the sole required
  aggregate gate. Updated workflow documentation accordingly.
- Open UI PR audit (2026-12-15): #3119 and #3120 both lack all three required
  checklist phrases and must add them. No unrelated PRs were modified.
- PR #3139 draft run 49497894238: Secret Scan failed specifically at the CI marker
  step on a temporary PR-body fixture. UI checker inspected 16 actual changed files. Remove fixture, then prove clean recovery (pending full CI).
- Both ideas linked to PR #3139, remain draft until merged. CI/main/deploy follow-up
  stays tracked in the PR and local workflow state after this task is archived.
