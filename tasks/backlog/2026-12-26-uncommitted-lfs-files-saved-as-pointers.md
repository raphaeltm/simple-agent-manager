# New Git LFS files are saved only as pointers when a chat sleeps

## Problem

A sleeping chat's uncommitted files are saved as a Git tree (`snapshotTreeWriter.write`, `packages/vm-agent/internal/server/session_snapshot_wip_trees.go`). For a path that Git LFS manages, `git add` stores a small pointer and puts the contents in `.git/lfs`, which the save does not contain. After a wake the file is a pointer whose contents were never uploaded, and nothing tells the agent.

## Context

Found by the review of PR #3288 (`tasks/archive/2026-12-26-sleep-asks-the-agent.md`). It existed before that PR for files under the per-file limit. By reading only: not reproduced with a real LFS repository yet.

## Acceptance Criteria

- [ ] Reproduced with a real LFS repository on both runtimes
- [ ] The contents of new or changed LFS files survive a sleep, or the save reports them as left out and important
- [ ] LFS contents that are already on the remote are not saved again
