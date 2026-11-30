# Weekly queue and memory reconciliation (2026-11-30)

SAM task `cron-…3d806a`, output branch `sam/weekly-queue-memory-reconciliation-3d806a`.
Task-file-only change: no code, so no staging deploy (rule 13 exemption).

## Problem

`tasks/active/` and `tasks/backlog/` drift from reality: files stay put long after their PRs merge,
and the backlog collects shipped, obsolete and duplicate entries. Agents then plan from a stale queue.

## Research findings

- `tasks/active/` held 7 files (not ~75). Six had merged PRs: #2986, #2988, #2994, #3009, #3015,
  #3021. The seventh (`2026-11-26-installation-keys-out-of-pulumi-and-ci.md`) is still owned by
  sleeping SAM task 01M8C74NYMDP2YYPAG17VXJB78: #3019 merged, but D2 (purge runbook), D3 part 2
  (Origin CA retirement) and D4 (GitHub secret deletion signal) remain. Left in place and untouched
  so its owner's branch does not conflict.
- `tasks/backlog/` held 352 files. Classified by five read-only agents with verified evidence
  (merged PR, commit or current code); unsure items kept.
- Open PRs: 7, oldest #2993 opened 2026-11-23T19:41Z (6.4 days on 2026-11-30T06:00Z). None is older
  than 7 days, so no nudge comments are due. The six-hourly PR Shepherd (running now) triages them.

## Checklist

- [x] Archive completed `tasks/active/` files and close their stale checkboxes with PR evidence
- [ ] Classify every backlog file (shipped / obsolete / duplicate / keep)
- [ ] Delete or archive the verified non-keep backlog files; one-line rationale each in the PR body
- [x] Check open PRs older than 7 days (none)
- [ ] `pnpm quality:agent-context-budget --check` and format check on the changed markdown
- [ ] task-completion-validator review

## Acceptance criteria

- Every archived active file names the merged PR that completed it.
- Every removed backlog file has a one-line rationale with evidence in the PR description.
- No backlog file that is still plausibly open is removed.
