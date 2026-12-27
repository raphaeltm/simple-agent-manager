# Devcontainer startup hooks run before a filtered clone is made usable for an old Git

## Problem

`ensureContainerGitCanUseClone` (`packages/vm-agent/internal/bootstrap/repository_clone.go`) runs after
`ensureDevcontainerReady`, because the Git version is known only once the container runs. `devcontainer up`
has then already run `onCreateCommand`, `updateContentCommand`, `postCreateCommand` and `postStartCommand`.

In a devcontainer with Git older than 2.24, a hook that reads file contents of another commit (checkout,
`git show`, `git diff` against another branch) can fail or leave files out. With Git older than 2.7, any
Git command in a hook fails. A hook that fails makes SAM start its fallback container with the build error,
so it is visible, and saved work is not affected. A hook that checks out another commit can also succeed
while files are left out; those then show as deleted in `git status`, and the later repair does not put
them back. Hooks that use only the current checkout or commit
history work with Git 2.7 and later.

## Context

Raised by Codex on PR #3272, which introduced filtered clones on VMs (github.com and gitlab.com). Not
changed there: the fix changes the startup order of every devcontainer, for a rare combination.

## Acceptance criteria

- [ ] Start the container with `devcontainer up --skip-post-create`, prepare the clone, then run the hooks
      with `devcontainer run-user-commands`, in both `Run` and `PrepareWorkspace`; or another way that
      gives the hooks a usable repository
- [ ] A hook failure still leads to the fallback container with its build error
- [ ] An integration test runs a hook that checks out an older commit with Git older than 2.24
