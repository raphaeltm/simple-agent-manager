# Weekly queue and memory reconciliation (2026-11-30)

SAM task `cron-10097148e43acf0be9372e423c6c621067569085208561d46452cd587a3d806a`, output branch
`sam/weekly-queue-memory-reconciliation-3d806a`.

Task-file-only change: no code, so no staging deploy (rule 13 exemption).

## Problem

`tasks/active/` and `tasks/backlog/` drift from reality: files stay put after their PRs merge,
and the backlog collects shipped, obsolete and duplicate entries. Agents then plan from a stale queue.

## Research findings

- `tasks/active/` held 7 files (the brief estimated ~75). Six had merged PRs: #2986, #2988, #2994,
  #3009, #3015, #3021.
- The seventh, `2026-11-26-installation-keys-out-of-pulumi-and-ci.md`, is still owned by sleeping
  SAM task 01M8C74NYMDP2YYPAG17VXJB78. #3019 merged, but D2 (purge runbook), D3 part 2 (Origin CA
  retirement, `tasks/backlog/2026-11-26-retire-origin-ca-key.md`) and the D4 signal remain. Left in
  place and unedited so its owner's branch does not conflict.
- `tasks/backlog/` held 352 files. Five read-only agents classified them, each non-KEEP verdict
  with a merged PR, commit or code check; I re-checked each removal myself. Last week's full audit
  (#2983) already removed the easy cases, so almost everything is still open.
- Open PRs: 7. The oldest, #2993, opened 2026-11-23T19:41Z (6.4 days at 2026-11-30T06:00Z), so
  none is older than 7 days and no nudge comment is due. The PR Shepherd running at the same time
  confirmed every hold is unchanged and asked this run not to post duplicate nudges.
- Deviation from /do: the task file ships in this PR instead of a direct push to `main` (the brief
  asks for one cleanup PR; a direct push would trigger an extra production deploy). The output
  branch was already checked out in the primary directory, so no separate worktree was used.
- Lesson from last week's run applied: grep for references to every moved path. Two pointers named
  a moved `tasks/active/` file and were repointed.

## Checklist

- [x] Archive completed `tasks/active/` files; tick their stale gate lines with PR evidence and
      append a dated reconciliation note
- [x] Repoint references to the moved files (one backlog file, one archive note)
- [x] Classify all 352 backlog files (5 read-only slices)
- [x] Remove the 2 verified non-KEEP backlog files and fold the duplicate's remaining step into the
      file that covers it; one-line rationale for each in the PR body
- [x] Check open PRs older than 7 days (none)
- [x] Part 2: SAM knowledge and idea hygiene (outside the repo)
- [x] Digest via `update_task_status`

## Acceptance criteria

- [x] Every archived active file names the merged PR that completed it
- [x] Every removed backlog file has a one-line rationale with evidence in the PR description
- [x] No backlog file that is still plausibly open was removed (unsure → kept)
- [x] Only files under `tasks/` change

## Backlog audit results

- 352 files: KEEP 350, SHIPPED 1, DUPLICATE 1, OBSOLETE 0.
  - SHIPPED: `2026-11-22-selfhost-gcs-presign-without-hmac.md` (#2987; proof in
    `tasks/archive/2026-11-23-selfhost-box-object-uploads.md`).
  - DUPLICATE: `2026-11-04-session-title-zero-width-beside-long-connector-chip.md`. The title bug
    shipped in #2717; its last step (unquarantine the nested-sidebar spec) is now an acceptance item
    in `2026-11-13-nested-sidebar-audit-onboarding-overlay.md`.
- Rejected agent verdict: `2026-10-24-regenerate-ideas-feature-screenshot.md` was proposed SHIPPED,
  but its first acceptance item (a shot showing the Start work button) is still not met. Kept.
- Flagged, kept: `2026-02-17-persistent-terminal-sessions.md` and
  `2026-11-22-terminal-replay-before-fit-overwrites-line.md` become obsolete if the browser-terminal
  removal Raphaël decided on 2026-11-25 (idea 01M86SF2WQ4XJRTEG93SB1SHE1, step 0) is authorized.
  Building it has not been authorized yet.
