# Remove the fork-sync update path after the history restart

## Problem

On 2026-12-19 at 23:03 UTC SAM's `main` was replaced by one fresh root commit (`1e9c7ba`) with the
same tree; old `main` is kept as the tag `archive/pre-fresh-root-2026-12` (idea
01M9R56G5VCK40K2P9037Y13NC, runbook `docs/guides/history-restart.md`, "After" step 2). A fork
created before then shares no history with the new `main`, so the **Update Self-Hosted Instance**
workflow (`update-self-hosted.yml`, `git merge --ff-only`) can no longer update it. Raphaël decided
to retire fork sync: self-hosters update through the installer and their installation service
(policy 4d205820: retire fork + GitHub Actions as an install/update path).

## Research findings

- `.github/workflows/update-self-hosted.yml`: the workflow itself.
- `scripts/quality/deploy-safety.test.ts`: one `it(...)` case only for this workflow.
- `scripts/quality/deployment-workflow-hardening.test.ts`: the committer-identity test filters
  `::error::` lines; its comment cites `update-self-hosted.yml` as the example. That workflow is the
  only one with a git command in an `::error::` line, but the filter is generic and still protects
  future workflows, so keep the filter and reword the comment.
- `self-hosting.mdx`: "Updating an Existing Self-Hosted Instance", Option A (workflow), the
  "Update forward, not back" caution, Option B step 1 (sync fork with upstream: also impossible for
  pre-restart forks), the migration troubleshooting link and the R2 CORS troubleshooting link.
- Links to `#option-a-update-self-hosted-instance-workflow`: `self-hosting.mdx` (x2),
  `admin-settings.md`, `recent-product-changes.md` (historical).
- `installer.mdx` "Move an existing SAM to the installer" names the workflow as one that must not run.
- `installer.mdx` "Update your SAM" / "If SAM's GitHub history was replaced" is the new update path.
- `CLAUDE.md` Development Approach item 5 and Deployment list.
- `local-development.md` and `architecture/overview.md` say forks deploy "the synced commit".
- Historical: `recent-product-changes.md` (lines ~846, ~1434, ~1546), blog
  `security-advisory-setup-takeover.md` line ~205 stay as history.

## Checklist

- [x] Delete `.github/workflows/update-self-hosted.yml`
- [x] Remove its test case in `deploy-safety.test.ts`; reword the comment in `deployment-workflow-hardening.test.ts`
- [x] Rewrite the self-hosting update section around the installer, with the pre-2026-12-19 fork note
- [x] Fix every `#option-a-update-self-hosted-instance-workflow` link (admin-settings, self-hosting, recent-product-changes)
- [x] Update `installer.mdx` takeover section
- [x] Add a one-line history note to the historical changelog / blog mentions
- [x] Update `local-development.md` and `architecture/overview.md` fork wording
- [x] Update `CLAUDE.md` (item 5 and Deployment list); `pnpm quality:agent-context-budget --check`
- [x] Update `docs/guides/history-restart.md` "After" step 2 with the PR number
- [x] www build / link check, deploy-safety tests (PR #3177)

## Acceptance criteria

- No file outside historical changelog/blog/task archive references `update-self-hosted.yml` or the
  removed anchor.
- `pnpm --filter @simple-agent-manager/www build` passes (link check).
- `scripts/quality` deploy-safety and workflow-hardening tests pass.
- `pnpm quality:agent-context-budget --check` passes.
