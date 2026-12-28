# Weekly queue and memory reconciliation (2026-12-28)

SAM task `cron-0ceba7cc…e22ce2`, branch `sam/weekly-queue-memory-reconciliation-e22ce2`.

## Problem

Check the work-tracking surfaces against what actually shipped, so the queue shows only open work:
`tasks/active/`, `tasks/backlog/`, open PRs older than 7 days, and SAM knowledge and ideas.

## Research findings

- **`tasks/active/` held 8 files, not ~75 as the brief estimated.** All 8 shipped. The merge commit
  of each has green `main` CI:
  - `2026-12-12-behavior-preserving-code-reduction`: #3175 closed, its work split into #3219 to
    #3243, all merged.
  - `2026-12-18-passkeys-totp-two-factor`: #3173.
  - `2026-12-21-agent-model-catalog-refresh`: #3183.
  - `2026-12-21-dec16-compose-go-residuals`: #3185.
  - `2026-12-21-dec16-metadata-proxy-residuals`: #3186.
  - `2026-12-22-provider-orphan-failure-recovery`: #3195.
  - `2026-12-23-project-git-experiments`: #3218.
  - `2026-12-27-keep-long-running-agents-sam-tools`: #3307, then #3319 and #3322.
- **`tasks/backlog/` held 399 files, not ~260.** The full audits ran on 11-23 and 11-30. This is a
  delta audit: the 68 files added since last week, older entries whose cited files are gone, and
  older entries in areas that merged PRs touched. Those were checked by reading code; no tests were
  run for them. The rest were not re-read this week.
- **No open PR is older than 7 days.** The 8 open PRs date from 2026-12-26 to 2026-12-28, so no
  status comments were due.
- **Gitleaks reviewed baseline:** 10 entries expire on 2027-01-06 and 4 on 2027-01-13. The next
  weekly run is 2027-01-04, before the first expiry, and must renew them. Otherwise secret scanning
  fails on every PR from 2027-01-06. No reason names a path moved here.

## Checklist

- [x] Move the 8 shipped active files to the archive, with a dated note. Boxes with no evidence stay
      open and say why.
- [x] Remove 12 backlog files (below)
- [x] Narrow 26 backlog files with a dated note on what shipped and what is left
- [x] Repoint references to moved and removed files. This includes link-only edits in eight backlog files
      that are not otherwise changed.
- [x] Check open PR ages
- [x] Check the Gitleaks baseline expiry dates
- [x] SAM memory hygiene (below)

### Removed from the backlog

Merged into another file, with every distinct criterion kept:

| Removed                                                       | Now in                                                             | Why                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------- |
| `2026-12-25-runtime-tunables-check-misses-package-env-types`  | `2026-12-16-runtime-tunables-ratchet-blind-to-package-env`         | Same gap in the same check                   |
| `2026-12-27-runtime-tunables-check-depends-on-built-packages` | `2026-12-16-runtime-tunables-ratchet-blind-to-package-env`         | Same gap in the same check                   |
| `2026-12-28-runtime-tunables-check-misses-package-env`        | `2026-12-16-runtime-tunables-ratchet-blind-to-package-env`         | Same gap in the same check                   |
| `2026-12-27-snapshot-tests-read-host-codex-home`              | `2026-12-27-snapshot-tests-depend-on-codex-home`                   | Same tests reading the host environment      |
| `2026-12-15-snapshot-test-ambient-state-roots`                | `2026-12-27-snapshot-tests-depend-on-codex-home`                   | Same tests reading the host environment      |
| `2026-12-26-workspace-plus-session-is-invisible`              | `2026-12-22-workspace-plus-menu-agent-invisible-on-chat-workspace` | Same bug                                     |
| `2026-12-24-mermaid-image-nodes-load-third-party-images`      | `2026-12-25-chat-markdown-loads-outside-images`                    | Same leak, same fix                          |
| `2026-12-24-library-preview-conditional-requests`             | `2026-12-25-kept-chat-attachment-read-caching`                     | Same preview caching work                    |
| `2026-12-23-instant-session-artifacts-clone-auth`             | `2026-12-27-instant-git-token-node-status-race`                    | Same clone error; the shared cause is likely |

Shipped or obsolete:

| Removed                                                 | Why                                                                                                                                                                                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `2026-12-10-installer-staging-smoke-propagation-flakes` | Mostly shipped in #3176: the claim and landing steps retry 404 and 503 within a time limit and log status and `cf-ray`. Whether they should also wait out a 500 stays open in `2026-11-06-installer-smoke-real-consent-scopes-and-flakes` |
| `2026-02-17-persistent-terminal-sessions`               | Obsolete: #3246 removed terminals                                                                                                                                                                                                         |
| `2026-11-22-terminal-replay-before-fit-overwrites-line` | Obsolete: #3246 removed terminals                                                                                                                                                                                                         |

## Memory hygiene

- **Knowledge:** 10 observations updated, 5 removed as wrong or outdated, 4 confirmed.
- **Repeated feedback this fortnight:** Raphaël loses the thread when a reply does not open with a
  plain line of context. Saved under `ResponseStyle`.
- **Ideas:** 1 completed with a merged PR (#3312), 5 retitled or narrowed, 2 given a note, 6 reviewed
  and still accurate.
- **Policies:** no change. No stated preference was missing one.

## Acceptance criteria

- [x] No file in `tasks/active/` belongs to work that already merged
- [x] Every removed backlog file has a one-line reason, and nothing plausibly open was dropped
- [x] No link points to a file this change moved or removed, apart from historical weekly ledgers and
      two files that say the target was removed

## Review

The task-completion-validator found nothing CRITICAL or HIGH. Its three MEDIUM findings were valid and
are fixed: the Mermaid criterion covers every surface again, the installer uninstall box is open again,
and the orphan sweep note states what the code does. The LOW findings are fixed or answered in the PR.
