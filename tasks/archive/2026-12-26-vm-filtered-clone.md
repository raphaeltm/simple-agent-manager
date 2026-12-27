# Clone VM workspaces without old file contents

PR #3272 (10WH). SAM tasks: written by the speed hunt on 2026-12-25, finished by
`01MAT2E2ZPBHEWK9C4Z92B5JF0`. Raphaël approved merging the 10WH speed PRs on 2026-12-26 "if everything
is well tested".

## Problem

Every start and wake of a VM workspace waits for a full `git clone`: about 1.6 GB for this repository,
of which about 96 MB is needed to start. Instant workspaces have cloned with `--filter=blob:none` since
July; VM workspaces did not. The numbers are for GitHub.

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
   uncommitted deletions and could commit them. The first fix, `git reset --hard` afterwards, could
   delete work that was already in the checkout and failed on a left-over `index.lock` after a timeout.
   → 5
6. #3288 decides which new files to leave out by reading sizes and contents of committed files, and was
   tested only on full clones. → 6
7. `git stash` entries are not in any save, on VM and Instant, with and without this change: a bundle
   holds only the `worktree` and `index` refs (`createContainerWIPBundleWithGitState`). Not caused by this
   PR and not changed here. Deferred: `tasks/backlog/2026-12-26-git-stash-is-lost-on-sleep.md`.
8. Git before 2.24 in a devcontainer (Debian 10 has 2.20) does not know the clone is partial. A branch
   checkout there reported success and left files out (reproduced with git 2.20.1). → 7
9. The clone wrote its token to `.git/config` until it finished, which now includes a download. → 8
10. On a branch with several pushed commits, a save needs their old file versions, so it now also fails
    when the Git host answers `ls-remote` but not downloads. Before, only a host that did not answer
    `ls-remote` made it fail. → 11. What remains: `tasks/backlog/2026-12-26-saves-need-the-git-host.md`.
11. A clone stopped at its deadline left its download helper running. It recreated `.git` after the
    workspace had been cleared, and the next attempt accepted an empty workspace. → 9
12. Git before 2.31 in a devcontainer (Debian 11, Ubuntu 20.04) refuses `git bundle create --stdin` with
    "Refusing to create empty bundle", so uncommitted work could not be saved there. Also on `main`. → 10
13. Git before about 2.29 could not save once the remote default branch moved, also on `main`. It now saves
    from what is on disk (→ 11). What remains: `tasks/backlog/2026-12-26-old-git-cannot-save-after-main-moved.md`.
14. When the agent dies during a clone, the next bootstrap accepts a checkout without files. Older than
    this change. Deferred: `tasks/backlog/2026-12-26-agent-death-during-clone-leaves-no-files.md`.
15. When the chat's remote branch is deleted during the sleep, uncommitted work is not put back and the
    save is kept. Also on `main`. Deferred: `tasks/backlog/2026-12-26-wake-after-the-branch-was-deleted.md`.
16. The filter does not help on every host. On one staging VM, a copy of this repository on Cloudflare
    Artifacts (230 MB) took 57-60 s with the filter and 29-50 s without; this repository from GitHub
    (1.6 GB) took 16 s instead of 107 s. From GitLab.com a
    large repository took 3-4 s instead of 20 s. → 12
17. Git before 2.17 in a devcontainer cannot read a filtered clone. Real git 2.11 reported a successful
    checkout of an older commit without the file, and git 1.8 refused every command. → 13
18. Instant workspaces keep the filter for Artifacts, where a VM was slower with it. Not measured there.
    Deferred: `tasks/backlog/2026-12-26-instant-clones-from-artifacts-are-filtered.md`.
19. Startup hooks of a devcontainer run before 7 and 13 take effect. Deferred:
    `tasks/backlog/2026-12-27-devcontainer-hooks-run-before-the-old-git-fix.md`.

## Checklist

- [x] 1. VM clones use `STANDALONE_CLONE_FILTER` (`cloneWorkspaceRepository`)
- [x] 2. The clone credentials stand in for one command only (`createCheckoutBranch`)
- [x] 3. A failed clone clears the workspace directory
- [x] 4. A wake into a filtered clone whose Git host fails reports the repository as not restored, and the
      save can be recovered into the same clone once the host answers, on both runtimes
      (`TestGitHostFailureDuringWakeLeavesTheSaveRecoverable`)
- [x] 5. A restore downloads the files before it touches the checkout (`replaceSnapshotCheckout`), so a host
      that refuses or never answers changes nothing, including work that was there already
      (`TestReplaceSnapshotCheckoutChangesNothingWithoutTheFiles`)
- [x] 6. The sleep round-trip tests of #3283 and #3288 run on filtered clones
- [x] 7. An old git in the devcontainer gets the setting it does read (`SupportOldGitInPartialClone`)
- [x] 8. The token is never on disk (`authenticatedGitCommand`)
- [x] 9. Stopping git also stops its helpers (`gitrepo.StopWithHelpers`,
      `TestVMCloneStoppedAtTheDeadlineLeavesNothingBehind`)
- [x] 10. A save passes its revisions as arguments (`createSnapshotBundle`, `TestSnapshotBundleNeedsNoStdinForOldGit`)
- [x] 11. A save works while the Git host refuses downloads or does not answer (`writeSnapshotBundle`,
      `TestSaveOnPushedBranchDoesNotNeedTheGitHost`), and keeps pushed commits whose files are on disk
      (`TestSaveWithoutTheGitHostKeepsPushedCommitsThatAreOnDisk`)
- [x] 12. VMs use the filter only for github.com and gitlab.com (`gitrepo.CloneFilterSpeedsUp`,
      `TestVMCloneIsFilteredOnlyWhereThatIsFaster`)
- [x] 13. The VM completes the clone when the devcontainer has such a git (`ensureContainerGitCanUseClone`,
      `TestCompleteCloneGivesAnOldGitEveryFile`, `TestEveryStartCompletesTheCloneForAnOldGit`; with real git 2.11 in Docker:
      `TestIntegration_OldGitInDevcontainerGetsAFullClone`)
- [x] Public docs: `vm-agent.md`, `instant-sessions.md`

## Acceptance criteria

- [x] New, existing and default branches of a private repository clone filtered, without a stored token
      (`TestVMCloneOfPrivateRepositoryIsFilteredOnEveryBranchKind`)
- [x] A remote without filter support, and the filter switched off, give a full clone
- [x] Saves move between full and filtered clones in both directions (`TestBasisBundleRestoresIntoPartialClone`)

Staging on a real VM is a merge gate of PR #3272 and its evidence is recorded there: start times next to
`main`, ordinary Git work, sleep and wake compared by checksum, a chat that slept on the old agent, and an
Instant chat.
