# Repo History Bloat: Purge Accidentally-Committed Agent State + Add Size Guard

> **Reconciliation 2026-12-21 (weekly queue audit): narrowed to text-blob size protection.**
>
> - **Decision: done.** On 2026-12-13 Raphaël chose a fresh history in the same GitHub repository,
>   not `filter-repo` (idea `01M9R56G5VCK40K2P9037Y13NC`). PR #3127 prepared the deploy paths.
>   `main` restarted on 2026-12-19 at root commit `1e9c7ba71`. A `--single-branch` bare clone of
>   `main` measured on 2026-12-21 packs to 61.9 MiB (12,876 objects).
> - **Auto-commit: done.** Removed by #2363 (see the 2026-10-26 note below).
> - **Blob guard: partly done.** `pnpm quality:large-binaries`
>   (`scripts/quality/check-large-binaries.ts`, from #3122) runs on every pull request. It sizes
>   only files git classifies as binary (`git diff --numstat` reports `-`). A large text blob, such
>   as the ~7 MB plugin-catalog JSON files in this incident, passes it. `.codex/` is gitignored,
>   which removes that particular source. CodeRabbit flagged this on #3182. **Still open:** decide
>   whether oversized text blobs need the same size threshold, and add it if so.

> **Reconciliation 2026-10-26:** The auto-commit is gone. #2363 (`bde4f9821`, source #2355)
> removed the completion stage/commit/push/PR path from
> `packages/vm-agent/internal/server/server.go`, so the "chore: save agent work" commits that
> carried runtime state and binaries can no longer happen; sleep snapshots stage into a temporary
> index only (`session_snapshot_wip.go:46-58`). Pointers moved: `.codex/*` is now `.gitignore:66`,
> the state-file notes `:84-91`, and the stale-binary check `ci.yml:180`. Still open: Raphaël's
> history-rewrite decision and a byte-size blob guard.

> **Reconciliation 2026-10-12:** The auto-commit now stages the `/do` and `/workflow` state
> files. #2227 (`97f454fdc`) stopped gitignoring `.do-state.md` and `.workflow-state.md`, so sleep
> snapshots keep them (`.gitignore:79-86`). The completion auto-commit still runs `git add -A`
> with no exclusion (`packages/vm-agent/internal/server/server.go:1717`, called at `:1505`).
>
> - **Branches:** 37 "chore: save agent work" commits touched those files on remote branches
>   between #2227 and 2026-10-12. The month before had none.
> - **`main`:** two such commits reached its history through merge commits: `ac037ed47` (via #2303)
>   and `cba976fa1` (via #2307). Each was undone by a later commit (`fd0a4dfbf`, `43fccea52`), so
>   the net tree change is zero. `quality:runtime-state-files` keeps them out of a PR's net diff.
> - **Tracking:** SAM idea `01M4E7NERTBA6NR9MJB193AW0J` tracks the fix: exclude runtime-state paths
>   from the autosave and stop opening PRs from intermediate turns.

> **Reconciliation 2026-10-05:** A new instance of the auto-commit problem, this time a behavior change rather than bloat. The vm-agent rewrites a SAM-managed block inside the tracked `.codex/config.toml` (`packages/vm-agent/internal/acp/codex_config.go:240-244`), and "chore: save agent work" auto-commits carried that rewrite to `main` inside #2217: `c9316fb3f` set `model_reasoning_effort` back to `"low"`, undoing the deliberate `2f78efcff` ("preserve shared Codex reasoning setting", `"medium"`). Four auto-commits on 2026-10-01 touched only that file, and `main` still says `"low"`. The blob guard and the rewrite decision are still open.

> **Reconciliation 2026-09-30 (weekly queue audit): partially shipped; still open.**
>
> - **Shipped:**
>   - `.codex/*` and the `packages/vm-agent/vm-agent` binary are gitignored (`.gitignore:19,63`;
>     `.codex/` untracked by PR #1622), so the auto-commit's `git add -A`
>     (`packages/vm-agent/internal/server/server.go:1700`) no longer stages them.
>   - CI rejects a tracked vm-agent binary: `pnpm quality:no-tracked-stale-binaries`
>     (`scripts/quality/check-no-tracked-stale-binaries.ts`, `.github/workflows/ci.yml:160`;
>     PR #1712, 65d67abf8).
> - **Still open:**
>   - Raphaël's decision on the history rewrite. History still holds 41 object entries for
>     `.codex/logs_2.sqlite` (the local pack is about 630 MiB), and no knowledge entry or idea
>     records a decision.
>   - A size-based large-blob CI guard. None exists; `quality:file-sizes` counts lines, not bytes.

## Problem

The repository's pack size tripled to **371 MiB** on 2026-07-17/18. "chore: save agent work" auto-commits pushed `.codex/` runtime state directly to `main`: 17 copies of a ~10–12 MB SQLite log (`.codex/logs_2.sqlite`), multiple ~6 MB WAL files, ~7 MB plugin catalog JSONs, a 7 MB `.pptx` template asset, and two compiled `packages/vm-agent/vm-agent` binaries (18.4 MB + 9.3 MB). Blobs >2 MB in history total **413 MB**. PR #1622 (2026-07-17) stopped tracking `.codex/` but did not (and cannot, without history rewrite) remove the blobs from history.

This bloat broke all production instant-container sessions (full clone crossed the 30s create-workspace timeout — see `tasks/archive/2026-07-19-fix-instant-container-clone-timeout.md`), and it permanently slows every clone/fetch/CI checkout until history is rewritten.

## Proposed Work (needs explicit human sign-off — history rewrite is destructive)

1. **Decision (Raphaël)**: rewrite `main` history with `git filter-repo` (or BFG) to strip `.codex/**`, `packages/vm-agent/vm-agent`, and blobs > ~5 MB that are not intentional assets. Requires a coordinated force-push, re-clone by all agents/workspaces, and invalidates open PR bases. GitHub support may need to run GC to actually shrink the server pack.
2. **Guard rails (no sign-off needed, can ship anytime)**:
   - [ ] Pre-push/CI check that rejects blobs over a configurable size (e.g. 2 MB) outside an allowlist (fonts, og-images).
   - [x] Fix the "chore: save agent work" auto-commit path to respect gitignore semantics before staging (it committed `.codex/` state that was meant to be untracked) and to never commit compiled binaries (`packages/vm-agent/vm-agent`).
3. **Not in scope**: the instant-session partial-clone fix already shipped separately and removes the operational urgency.

## Acceptance Criteria

- [x] Raphaël has explicitly decided for/against the history rewrite (do NOT execute without sign-off)
- [ ] Large-blob CI guard in place and green on main (binary files covered by `quality:large-binaries`; text blobs not yet)
- [x] Auto-commit path can no longer commit ignored runtime state or build artifacts
