# Weekly queue and memory reconciliation (2026-12-21)

SAM task `cron-5de05575…93fd27`, branch `sam/weekly-queue-memory-reconciliation-93fd27`.

## Problem

Check the work-tracking surfaces against what actually shipped, so the queue shows only open work:
`tasks/active/`, `tasks/backlog/`, open PRs older than 7 days, and SAM knowledge and ideas.

## Research findings

- **History restart.** `main` restarted on a fresh root commit (`1e9c7ba71`) on 2026-12-19, so
  `git log` holds only 4 commits. Old PR numbers can be checked only through GitHub
  (`gh pr list --state all`: 3,128 PRs, of which 2,826 merged, 296 closed and 6 open).
- **`tasks/active/` held 2 files, not ~75 as the brief estimated.** Both belong to merged PRs:
  - `2026-12-15-codspeed-coverage.md`: #3145, merged 2026-12-15.
  - `2026-12-16-library-remove-folder-limit.md`: #3166, merged 2026-12-16.

  Every box in both was already ticked.

- **`tasks/backlog/` held 339 files, not ~260.** The full audits ran on 11-23 (#2983) and 11-30
  (#3026). The 12-07 and 12-14 runs were delta audits. This week is also a delta audit:
  - filename slugs against `tasks/archive/`: only `replace-source-contract-tests`, a deliberate
    partial follow-up, kept as in earlier weeks;
  - the 15 entries dated 2026-12-08 or later, each spot-checked against code or a live probe.
    All are still open. staging2's `/api/github/webhook` still answers 500 to a bad-signature
    probe, where primary staging answers 401. `packages/ui/src/brand/header.css:1` still declares
    an unscoped `.header`. `startJob()` in `apps/installer/src/service/jobs.ts` still verifies the
    source before it responds. `runtime-tunables-baseline.json` still has no `ARTIFACTS_BROWSE_*`
    entry;
  - keywords for every PR merged since 2026-12-13 (#3121–#3180): boot recovery, Artifacts
    browsing, warm session switch, Sleep after disconnect, AI usage counted once, never-attached
    workspaces, the squash `[skip ci]` marker, CI flakes, Admin Logs filters, D1 RPC stream
    disconnects, oversized idea writes, CodSpeed, smoke session revocation, the installation
    service owner page, fork-sync, the 0138 alias and the history restart.
  - The keywords found two shipped entries and two partly shipped ones (below). The other hits
    were incidental wording.
- **Shipped backlog entries:**
  - `2026-04-24-library-like-escape-clause.md`: #3166 added `ESCAPE '\'` to every Library LIKE
    (`apps/api/src/services/file-library-like.ts`), with real-SQLite tests.
  - `2026-07-19-repo-history-bloat-cleanup.md`: all three criteria are met.
    - Decision: Raphaël approved the fresh history on 2026-12-13, and it ran on 2026-12-19.
    - Blob guard: `pnpm quality:large-binaries`, from #3122, runs in CI.
    - Auto-commit: removed by #2363.
- **Partly shipped:**
  - `2026-12-10-internal-repo-size-headroom.md`. The remedy landed: `main` now packs to
    61.9 MiB (single-branch bare clone, 2026-12-21), down from about 497 MB. Making the size
    visible is still open.
  - `2026-10-24-codspeed-parsecompose-noise-and-stale-baseline.md`. #3145 fixed the stale
    baseline: every `main` push now runs CodSpeed. The noise floor and the docs note are still
    open.
- **No PR was opened more than 7 days ago.** The 6 open PRs date from 2026-12-19 to 2026-12-21,
  because GitHub closed every open PR into `main` at the restart. Three of them carry older work,
  re-homed from their originals:

  | PR    | Original | Original opened |
  | ----- | -------- | --------------- |
  | #3176 | #2993    | 2026-11-23      |
  | #3175 | #3116    | 2026-12-12      |
  | #3174 | #3117    | 2026-12-13      |

  They get the weekly status comment. #3173 (passkeys, new 12-18 work), #3179 and #3181 are new.

- **Merge freeze.** Raphaël approved it on 2026-12-20: maintenance channel `maintenance.pr-shepherd`,
  seq 865, from production-takeover task `01M9R5S2AD655MDN47RRP0EBKX`. At seq 867 the owner kept it
  until the takeover finishes, even with `deploy.yml` disabled (`disabled_manually`), because merges
  move `main` under the takeover. Nothing through seq 880 lifts it. This PR waits for "freeze lifted"
  before merging. It changes only task records, so no production deploy is involved either way.
- **Gitleaks reviewed baseline:** the earliest expiry is 2027-01-06, after next week's run. No
  reason names a moved path. The Gitleaks binary is not installed in this
  workspace, so the PR's CI Secret Scan is the current-tree check.

## Checklist

- [x] Archive the 2 merged active records, each with a dated reconciliation note
- [x] Archive the 2 shipped backlog entries with evidence, and tick their met criteria
- [x] Narrow `2026-12-10-internal-repo-size-headroom.md` and
      `2026-10-24-codspeed-parsecompose-noise-and-stale-baseline.md`
- [x] Repoint references to moved paths (two archive notes that named the history-bloat backlog path)
- [x] Confirm no Gitleaks reviewed-baseline group expires before the next weekly run
- [x] Status comment on #3176, #3175 and #3174 (re-homed work older than 7 days)
- [x] SAM memory hygiene (knowledge, ideas, policies): see the task digest
- [ ] Merge after the takeover owner posts "freeze lifted"

## Acceptance criteria

- [x] `tasks/active/` holds no record whose PR has merged (only this task's own record)
- [x] Every archived or narrowed backlog file has a one-line rationale with evidence in the PR description
- [x] No backlog file that is still plausibly open was removed (unsure → kept)
- [x] No reference points at a moved path
- [x] Every PR carrying work older than 7 days has a dated status comment

## Review

- task-completion-validator: PASS. No CRITICAL or HIGH findings. Its notes and what was done:
  - **MEDIUM:** stale boxes. Ticked.
  - **LOW:** `%` has no direct test. The archived note already discloses this.
  - **LOW:** the blob guard runs on pull requests. The archived note now says so.
  - **LOW:** the 61.9 MiB figure comes from a separate clone. The object count matches.

## Memory hygiene (done 2026-12-21)

- **Updated:** DeploymentPreferences, RepoHostingStrategy, GitWorkflow, Prioritization and
  ReleaseTestingPolicy. The changes cover the deploy freeze state, the completed history restart,
  the skip-marker CI check, the current operator action, and the 12-16 and 12-18 staging decisions.
- **Added:**
  - AgentBehavior: check state yourself before asserting or asking.
  - InboxDesign: some items stay open on purpose as reminders.
  - CodeQuality: a limit must protect a real cost.
- **Retired:** StagingCoordination's GitHub deployment-lease note (#3126 removed the lease).
- **Confirmed:** Installer (#3176 hold) and StagingCoordination (service deploys).
- **Ideas:** this week's merged fixes were already marked completed by their owners (#3139,
  #3164, #3166). The history-restart plan idea stays open with its active owner.
- **Policies:** no change. No new explicit preference called for one.
