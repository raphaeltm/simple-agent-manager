# Prepare deploy and release paths for a fresh git history

Task: 01M9SFNADGRMZEC0VF5XR6XMYS (dispatched by 01M9R5S2AD655MDN47RRP0EBKX). Plan: idea 01M9R56G5VCK40K2P9037Y13NC.
Do NOT rewrite history in this task.

## Problem

Raphaël approved restarting SAM's history in the same GitHub repo: a new root commit force-pushed
as `main`, old `main` kept under an archive tag. After that, the installation service's forward-only
check refuses every update (deployed commits are unrelated to the new main), and release.yml skips
every release (the previous CalVer tag is not an ancestor of the new main).

## Research findings

- `apps/installer/src/service/source-policy.ts` `verifyAt`: order from the internal repo log
  (`internalAncestry` -> `not-ahead` for unrelated history) or GitHub compare. GitHub compare of
  unrelated commits answers **404 "No common ancestor between X and Y."** (verified on public repos
  with orphan gh-pages branches: three.js, reveal.js, normalize.css, select2), which `githubJson`
  maps to `ReadFailure(cause: 'missing')` -> today `unsupported-source`.
- `main-integrity.ts` `onUpstreamMain(sha)`: compare `sha...main` identical/ahead -> on main.
- Owner update: `jobs.ts` `updatePreview` -> `latestRelease` (newest vYYYY.MM.DD[.N] tag via
  ls-refs) -> `checkSource` -> approval -> `startJob('/update')` -> `requestJob` -> builder
  `/start` re-verifies with `config.previousSourceCommit` (`builder.ts`).
- Agent deploys: `agent-deploy.ts` -> `productionLineage` (on GitHub main) -> `checkSource`.
- Audit log: `agent-audit.ts` (agent calls only today; shown in the Agent access section).
- release.yml: candidates must be ancestors of origin/main (fine on new root); previous tag must be
  an ancestor of the release commit (breaks); generate-notes with an unrelated `previous_tag_name`.
- Ruleset "Main" (id 13102493): deletion, non_fast_forward, required status check
  `Durable Object Workers`. A force-push needs a temporary bypass actor.
- Ancestry/full-history audit: see the PR table.

## Checklist

- [x] source-policy: detect replaced history (new commit on GitHub main, previous known to GitHub,
      no common ancestor) -> `history-replaced`; accept only with owner approval flag
- [x] builder: job config `historyReplaced` re-verified by the builder; proof carries it
- [x] jobs.ts: update preview explains the replaced history; owner approval form; startJob passes it
- [x] agent deploy: `HISTORY_REPLACED` refusal (agents never get the path)
- [x] audit log: owner entry for the approval (and the outcome)
- [x] tests: refused without approval; accepted with owner approval to a main commit; refused for a
      non-main commit; agent refused; forward checks resume (need ahead) afterwards
- [x] release.yml: first release after a new root allowed only when previous tag commit shares no
      history with main and main has a different root; logged; notes not bounded by unrelated tag
- [x] release.yml test
- [x] cut-over script `scripts/deploy/fresh-root-cutover.sh` (explicit --confirm), plus doc section
- [x] rehearsal on throwaway resources (real git repos + real service code)
- [x] docs: installer guide (history replaced approval), runbook
- [x] PR lists every ancestry dependency: fixed / fine / moot

## Acceptance criteria

- Without owner approval, an update across replaced history is refused and the page explains why.
- With owner approval, the update to a GitHub-main commit is accepted, audited, built.
- A non-main target is refused; agent callers are refused.
- After the new baseline, normal updates still require `ahead`.
- release.yml releases the first green commit on a new root; normal-day check unchanged.

## Notes

- GitHub compare of unrelated histories answers 404 "No common ancestor" (checked live on public
  repos with orphan gh-pages branches); `/commits/<unknown sha>` answers 422, not 404.
- The ordinary internal-repo `not-ahead` refusal now costs one extra HEAD compare (only to tell an
  older commit from an unrelated one); its failure keeps the refusal `not-forward`.
- Rehearsal is local (real git, real script, real service code). A deployed throwaway service
  cannot rehearse the replaced history: its upstream is fixed in reviewed source to the real repo.
- jobs.ts was split (preview page moved to history-replaced.ts) to stay under 500 lines.
