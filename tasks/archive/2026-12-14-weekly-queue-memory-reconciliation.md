# Weekly queue and memory reconciliation (2026-12-14)

SAM task `cron-919206e8…0f5758`, branch `sam/weekly-queue-memory-reconciliation-0f5758`.

## Problem

Check the work-tracking surfaces against what actually shipped, so the queue shows only open work:
`tasks/active/`, `tasks/backlog/`, open PRs older than 7 days, and SAM knowledge and ideas.

## Research findings

- `tasks/active/` held 26 files, all written between 2026-11-23 and 2026-12-11. Every one belongs
  to a PR that has since merged: #2995, #2997, #2999, #3010, #3034, #3054, #3060, #3062, #3068,
  #3071, #3077, #3078, #3079, #3080, #3081, #3082, #3085, #3086, #3087, #3088, #3090, #3091, #3093,
  #3098, #3102 and #3108. The unchecked items were their post-merge steps: CI, CodeRabbit, merge,
  deploy and smoke. Production deploys followed them. One run failed: 48294751516 (2026-12-09,
  "Resolve container images", on #3078's merge). Run 48306218406 superseded it an hour later, and
  every other non-skipped run through 49214332731 on `dcfc956cf` succeeded, so last week's R2
  backend blocker is gone. The current tip `32dd147d8` (#3121) has no push CI or deploy: its
  squash body carries a literal `[skip ci]`. The next clean merge to `main` ships it.
- Two criteria could not be proven and stay unticked in their archived records, each with a reason:
  - the production signed-URL scrub count from #3102. It is a self-clearing hourly job over 2 rows.
  - #3098's "Deploy Staging finishes" criterion. #3126 retired that workflow, so the criterion is obsolete.
- `tasks/backlog/` held 345 files: 13 added and 17 removed since last week's run (#3053).
  This week's merges were mostly installer, staging-service and dependency work. Checks run:
  - filename slugs against `tasks/archive/`: only `replace-source-contract-tests`, a deliberate
    partial follow-up, kept as in earlier weeks;
  - keyword search for each of this week's merged PRs (GPT-6.3, steering, OAuth refresh rate
    limits, sleep failures, library reservations, debugging traces, cgo/reproducible builds,
    content-hash release identity, repo shrink, staging via installation services, deleted
    projects): two partly shipped items, both narrowed;
  - a duplicate scan of the 13 new entries against older ones: one overlap to consolidate and
    one related pair to cross-link.
- 1 open PR is older than 7 days: #2993 (opened 2026-11-23). Last week's other six (#2995, #2997,
  #2999, #3001, #3010, #3014) all merged. #3116–#3120 and #3127 are under 7 days old.
- Three Gitleaks reviewed-baseline groups expire before the next weekly run: two on 2026-12-18
  and one on 2026-12-20. Moving the Vitest task record changed the path that one reviewed finding's
  digest includes. With that digest stale, the current-tree scan reported 1 new finding on this
  branch. One more group's digest is no longer produced by any tree or open PR range.

## Checklist

- [x] Archive the 26 merged active records, each with a dated reconciliation note; tick only the
      post-merge items the merge and green production deploys prove, and leave unproven ones open
      with a reason
- [x] Narrow `2026-11-15-vm-agent-reproducible-build-across-runners.md`:
  - the VM-agent part shipped in #3099;
  - toolchain-in-identity was declined in #3121;
  - kept open for the `ubuntu-24.04` runner pins. The Playwright pin comments in `ci.yml` and
    `deploy-installer.yml` point at this file, which the task-completion validator caught.
- [x] Narrow `2026-12-10-internal-repo-size-headroom.md`. Its measurement is done, and #3122
      and #3121 changed the remedy picture. The rest stays open until the history restart.
- [x] Consolidate the installer smoke flake criteria from `2026-11-06-…-consent-scopes-and-flakes`
      into `2026-12-10-installer-staging-smoke-propagation-flakes.md`
- [x] Cross-link the two staging session-verification entries (2026-11-18 and 2026-12-14)
- [x] Confirm no reference points at a moved path
- [x] Status comment on #2993, the only PR older than 7 days
- [x] Gitleaks baseline:
  - renew the groups expiring 12-18 and 12-20 after a pinned 8.30.1 re-review;
  - re-pin the moved Vitest record's digest;
  - prune the dead digest after confirming that no open PR range needs it.
- [x] SAM memory hygiene (knowledge, ideas, policies): see the task digest

## Acceptance criteria

- [x] `tasks/active/` holds no record whose PR has merged
- [x] No reference points at a moved path
- [x] Every PR older than 7 days has a dated status comment
- [x] `pnpm quality:gitleaks:current` passes, and every open PR range passes with the new baseline
