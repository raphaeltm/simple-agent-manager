# A devcontainer with Git older than 2.17 cannot read a filtered clone

## Problem

VMs clone github.com and gitlab.com repositories without old file contents since PR #3272. Git before 2.17
inside the devcontainer cannot download the missing files, so a checkout of an older commit there can leave
files out. `SupportOldGitInPartialClone` (`packages/vm-agent/internal/gitrepo/partial_clone.go`) detects
this, but the bootstrap only logs a warning. Before the PR these containers had a full clone.

## Context

Raised by three reviewers of PR #3272. Not fixed there because the images concerned (Debian 9, Ubuntu
16.04, CentOS 7) are end-of-life and also ship a glibc older than 2.28, which current Node.js builds and
so most agent command-line tools need. This was reasoned, not run. An image with a newer Node.js runtime of
its own and an old Git would be affected.

## Acceptance criteria

- [ ] When the container's Git is confirmed older than 2.17, the clone is completed with the VM's own Git
      (`git fetch --refetch --no-filter --tags origin`) before the agent starts, or the user is told
- [ ] A Git version that cannot be read stays a warning
- [ ] A test covers both cases through the bootstrap
