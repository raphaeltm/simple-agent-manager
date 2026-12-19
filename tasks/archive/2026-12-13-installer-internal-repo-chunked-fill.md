# Installation service: fill the internal repo in pushes instead of one import

SAM task 01M9R4S2W1HVYJW0KWX1YZWPZ4 (parent 01M9EDM2BDMJGBGPHPS9NXJTKK). Design: Library
`/engineering/deployments/design-staging-deploys-via-installation-service.md`; plan idea
01M98WWPM916ASM0TM1J09TFS8.

## Problem

A new installation service (`sam-maintenance-1f8f98c50b3204db`, staging account, installer
472c847c7) shows "Internal repo unavailable: Cloudflare answered HTTP 413. Builds use GitHub, as
before." Its repo `<id>-source` was never created. PR #3107 creates the repo with one REST import
of GitHub `main` with full history (`importInternalRepo`), and its staging smoke only imported a
tiny fixture, so a full SAM import never ran live. The 413 is recorded as status `unavailable`,
and "Check again" re-runs the same import, so the service can never recover.

## Research findings

- `apps/installer/src/service/internal-repo.ts`: `importInternalRepo` posts `/repos/:name/import`;
  `refusal()` turns a 413 into `error: Cloudflare answered HTTP 413`, which `applyState` stores as
  the reason of the initial `unavailable` record.
- `apps/installer/src/service/repo-sync.ts`: `refreshInternalRepo` imports only when the probe says
  `missing`; `ownerSync` deletes and re-imports only for `failed`; the alarm rechecks
  `unavailable` every 6 h. A 413 therefore repeats forever.
- `apps/installer/src/service/sync-supervisor.ts` already splits a gap along GitHub's first-parent
  chain into pushes under 48 MiB / 40k objects and resumes from the internal branch. It fails on
  an internal repo with no `main` (`head()` throws `fetch-internal`).
- Artifacts REST `POST /repos {name, default_branch}` creates an empty repo (docs 2026-12-13).
- The workspace `CF_TOKEN` cannot import (401 code 10000); the installer workflow's staging
  `CF_API_TOKEN` can, so reproduction runs there.
- Local measurement: SAM main has 3,752 first-parent commits, 5,544 commits, 117k objects; packing
  a 26k-object range reuses deltas and takes ~0.4 s, so the split search is cheap.
- New repo created empty is never shallow: every pushed commit carries its full history.

## Reproduction (2026-12-13, staging account, deploy-installer run 49137567157)

Temporary probe step (removed before merge) importing `raphaeltm/simple-agent-manager` `main`
into throwaway repos `probe413-d27714a0-*`, all deleted afterwards (404/202):

| Request | Answer |
| --- | --- |
| full history | HTTP 413, code 10402: "Repository at ... exceeded the 40MB import limit. The full history was requested. Add a "depth" parameter ..." |
| depth 5000, 2000, 1000, 100, 1 | HTTP 413, code 10402: "... exceeded the 40MB import limit. Current depth is N. Try a smaller value ..." |
| `POST /repos {name, default_branch: main}` | HTTP 201; `GET /repos/:name` 200; `GET log?ref=main` 200 with `result: []` |

So no import of SAM can work: even one commit's tree is over 40 MB.

Local measurement: filling an empty bare repo with SAM main via the sync program took 150 s,
stored 496.6 MiB, non-shallow, 5,544 commits; `resolve-vm-agent-release.sh 472c847c7` gave
`65bddfed`, identical to the real checkout. Commit 76ebfeb9 (marketing screenshots) adds 81 MB in
one first-parent step, over the 64 MiB push cap: handled by carrier batches (sync-supervisor.ts).

## Implementation checklist

- [x] Reproduce the 413 on throwaway repos (full and depths) and record the response; delete them.
- [x] `internal-repo.ts`: create an empty repo (`createInternalRepo`) instead of importing; probe
      reports `empty` for a repo with no `main`; remove the import path.
- [x] Sync supervisor: fill an empty internal repo from the root commit; report first-parent
      progress (`done`/`total`); skip fetching the internal repo when GitHub's history already
      holds its head.
- [x] `repo-sync.ts`: `filling` state; start a fill job after creation; retry a stopped fill soon
      (configurable) and resume; "Check again" retries now; legacy `importing`/`failed`/HTTP 413
      records recover on the next check or alarm.
- [x] Page: "Filling internal repo: N of M commits"; errors say what failed and what happens next.
- [x] Staging smoke: create empty repo + real fill of the fixture via the sync program; opt-in full
      SAM fill (workflow_dispatch input) that checks a non-shallow clone and
      `resolve-vm-agent-release.sh`, records the size, deletes the repo.
- [x] Tests: split at push limits, resume after interruption, complete non-shallow history, page
      shows the real error and progress, legacy failed record recovers.
- [x] Docs: installer README / self-hosting docs mentioning the import; size headroom backlog note.
- [x] Remove the temporary probe step before merge.

## Acceptance criteria

- [x] A service with no internal repo creates one and fills full `main` history in pushes within
      the per-push limits; a clone is non-shallow and `resolve-vm-agent-release.sh` works.
- [x] An interrupted fill continues from the internal branch (sync-supervisor.test.ts, internal-repo.test.ts).
- [x] The service page shows fill progress and actionable errors; "Check again" retries the fill (internal-repo.test.ts).
- [x] A service whose first import failed recovers on its own after self-update (internal-repo.test.ts legacy cases).
- [x] Installer typecheck, lint, test and build pass; installer staging deploy passes.

## Pending live verification (push held by parent task until the staging 1 takeover ends)

- [x] Installer staging deploy from the branch passes, including the fixture fill smoke on real Artifacts (run 49150185386: empty repo filled in 1 push, non-shallow, deleted).
- [x] `artifacts_full_fill` dispatch (run 49150209420): SAM main filled on real Artifacts in 12 pushes + 5 carried batches, 240 s; clone 5,545 commits (3,753 first-parent), non-shallow, 560 MiB packed; `resolve-vm-agent-release.sh` gave 65bddfed; repo deleted.
- [ ] Re-pin the staging installer to main after merge (done after merge; see the PR and the report to the parent task).
