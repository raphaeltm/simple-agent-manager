# Clone VM workspaces without old file contents

PR #3272 (10WH). SAM tasks: written by the speed hunt on 2026-12-25, finished by
`01MAT2E2ZPBHEWK9C4Z92B5JF0`. Raphaël approved merging the 10WH speed PRs on 2026-12-26 "if everything
is well tested".

## Problem

Every start and wake of a VM workspace waits for a full `git clone`: about 1.6 GB for this repository,
of which about 96 MB is needed to start. Instant workspaces have cloned with `--filter=blob:none` since
July; VM workspaces did not.

## Research findings

1. `ensureRepositoryReady` (`packages/vm-agent/internal/bootstrap/bootstrap.go`) is the only VM clone.
   `cloneStandaloneRepository` is the Instant one, and agents on a person's own Linux machine (#3289) run
   the agent in that same standalone role, so they already clone this way and do not change. → 1
2. Checking out an existing output branch downloads files after `origin` lost its token. → 2
3. A dropped connection can leave `.git` without files, and the next attempt accepted it. → 3
4. A restore can need file versions that only the Git host has, when `main` moved during the sleep. A
   host failure then makes the restore fail. #3284 keeps that save and says so in the chat. → 4
5. When that download fails, `git checkout` has already deleted the files `main` gained during the sleep
   (checked with git 2.39 and 2.56). HEAD does not move, so the fresh agent would see them as its own
   uncommitted deletions and could commit them. → 5
6. #3288 decides which new files to leave out by reading sizes and contents of committed files, and was
   tested only on full clones. → 6
7. `git stash` entries are not in any save, on VM and Instant, with and without this change: a bundle
   holds only the `worktree` and `index` refs (`createContainerWIPBundleWithGitState`). Not caused by this
   PR and not changed here. Deferred: `tasks/backlog/2026-12-26-git-stash-is-lost-on-sleep.md`.

## Checklist

- [x] 1. VM clones use `STANDALONE_CLONE_FILTER` (`cloneWorkspaceRepository`)
- [x] 2. The clone credentials stand in for one command only (`createCheckoutBranch`)
- [x] 3. A failed clone clears the workspace directory
- [x] 4. A wake into a filtered clone whose Git host fails reports the repository as not restored, and the
      save can be recovered into the same clone once the host answers, on both runtimes
      (`TestGitHostFailureDuringWakeLeavesTheSaveRecoverable`)
- [x] 5. A failed restore puts the checkout's files back (`replaceSnapshotCheckout`)
- [x] 6. The sleep round-trip tests of #3283 and #3288 run on filtered clones
- [x] Public docs: `vm-agent.md`, `instant-sessions.md`

## Acceptance criteria

- [x] New, existing and default branches of a private repository clone filtered, without a stored token
      (`TestVMCloneOfPrivateRepositoryIsFilteredOnEveryBranchKind`)
- [x] A remote without filter support, and the filter switched off, give a full clone
- [x] Saves move between full and filtered clones in both directions (`TestBasisBundleRestoresIntoPartialClone`)
- [ ] Staging, on a real VM (evidence in PR #3272): start times next to `main`, ordinary Git work, sleep and
      wake compared by checksum, a chat that slept on the old agent, and an Instant chat
