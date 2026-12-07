# Weekly queue and memory reconciliation (2026-12-07)

SAM task `cron-7fb13ac9…08e6f8`, branch `sam/weekly-queue-memory-reconciliation-08e6f8`.

## Problem

Check the work-tracking surfaces against what actually shipped, so the queue shows only open work:
`tasks/active/`, `tasks/backlog/`, open PRs older than 7 days, and SAM knowledge and ideas.

## Research findings

- `tasks/active/` held 1 file, not the expected ~75. Last week's run (#3026) archived 6 of 7 and
  kept `2026-11-26-installation-keys-out-of-pulumi-and-ci.md` because its owner task was still
  sleeping. Both the owner (01M8C74NYMDP2YYPAG17VXJB78) and its coordinator
  (01M7XCE59V5X0WTNF1X3NFZP5J) were cancelled on 2026-12-04. #3019 and #3022 merged, and #3018
  was closed as superseded by #3011. The open steps (D3 part 2, the D2 runbook and the D4 notice) belong in
  `tasks/backlog/2026-11-26-retire-origin-ca-key.md`, which already tracks D3.
- `tasks/backlog/` holds 349 files. Since last week's full audit (#3026, 2026-11-30), the only PRs
  merged to main are #3032, #3040, #3051, docs PRs and dependency bumps. #3032 archived its own
  backlog file, and no backlog file was added. Checks run this week:
  - filename slugs against `tasks/archive/`: one near-match, `replace-source-contract-tests`, a
    deliberate partial follow-up, kept;
  - keyword search for this week's merged PRs (trace sampling, devcontainer Compose, MCP secret
    origin, every bumped dependency): no shipped item;
  - a title-level duplicate scan of the 2026-10 and 2026-11 entries: no duplicates;
  - code spot checks of 8 likely-shipped items (FailureCard token, `agent_completed_at` writer,
    registry push-credentials route, WEB_PUSH vars, Origin CA, Mermaid docs theme, Codex GPT-6.2
    runtime, fake AI upstream teardown): all still open on `main`.
- Backlog items that open PRs will move when they merge (kept): #3031, #3035, #3038, #3039.
- 7 open PRs are older than 7 days: #2993, #2995, #2997, #2999, #3001, #3010, #3014. #3027 is
  6d21h old, so it is not included. Every one is blocked by the same two operator items: staging
  Health Check (the #3014 header setup) and Deploy Production failing at
  "Validate Pulumi R2 Backend Access" since 2026-12-03.
- The Prettier debt baseline (`scripts/quality/format-baseline.json`) passed its `reviewBy` date at
  2026-12-07 00:00Z, so `pnpm format:check` failed on every branch. Measured again at `main`
  3baa59a1c with Prettier 3.10.1: 2168 unformatted files, down from 2180 on 2026-11-07. The
  formatter field was stale (3.8.3, while main has used 3.10.1 since #3049).

- Six Gitleaks reviewed-baseline groups expired on 2026-12-06 at 12:30Z, so Secret Scan, and through
  it the required `Durable Object Workers` check, failed on every PR. With pinned Gitleaks
  8.30.1, the current tree produced 48 findings, all already reviewed and none new.
  - Every expired or soon-expiring digest that the tree still produces sits at the path and
    content its review describes: env-var identifiers, PEM delimiters, documented placeholders and
    synthetic test fixtures.
  - Groups that expire before the next weekly run (2026-12-14) were handled in the same pass.
  - After the security-auditor's MEDIUM finding, every digest the tree no longer produces was removed, including those in groups not yet expired. That is 32 digests across 11 whole groups, and none is needed by any of the 19 open PR ranges (the auditor scanned each). The baseline now holds exactly the 48 live findings, and its earliest expiry is 2026-12-18.

## Checklist

- [x] Archive the orphaned active file with a reconciliation note, ticking only items with evidence
      in #3019
- [x] Move its open steps (D2 runbook, D4 notice) into `2026-11-26-retire-origin-ca-key.md`
- [x] Repoint references to the moved active path
- [x] Backlog delta audit (above): nothing to delete this week
- [x] Status comment on each open PR older than 7 days
- [x] Re-review the expired Gitleaks baseline groups (Secret Scan failed every branch from
      2026-12-06 12:30Z) and the ones expiring before the next weekly run
- [x] Refresh the expired Prettier debt baseline: measured count, current formatter, same 30-day
      review window (`reviewBy` 2027-01-06)
- [x] SAM memory hygiene (knowledge, ideas, policies): see the task digest

## Acceptance criteria

- [x] `tasks/active/` holds no file without a live owner
- [x] No reference points at a moved path
- [x] Every PR older than 7 days has a dated status comment
