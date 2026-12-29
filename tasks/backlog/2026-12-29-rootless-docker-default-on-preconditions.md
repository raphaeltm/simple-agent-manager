# Preconditions for turning rented-VM rootless Docker on by default

## Problem

PR #3338 adds the `vmWorkspaces.rootlessDocker` admin switch, off by default. Several things were
not shown live when it merged. Each must be done before anyone recommends turning the switch on by
default or makes it the default. Raphaël decides on the default.

## Context

- Task file: `tasks/active/2026-12-28-rootless-docker-rented-vms.md` (archived with #3338)
- Idea `01M4ER0YBMJ03NN592BYBY6VSR`; private details in the Library `/engineering/unprivileged-dind/`
- Related: `tasks/backlog/2026-12-28-rootless-docker-settings-outage-default.md` (the switch
  reads false when settings are unavailable; revisit with the default)

## The Node Reboot Check (Condition For Turning It On)

#3338 merged without a reboot check. Raphaël decided this on 2026-12-29 (ask
`01MB10BSC6B41PVX5KJA5ET6YE`): "Merge with the switch off; reboot becomes a condition for turning
it on". Until this check passes, the switch must not be made the default, and nobody should
recommend turning it on.

The check: on a rented node created with the switch on and running one workspace with an
uncommitted file, reboot the machine through the cloud provider, then wait for the agent's first
heartbeat. It passes only if all of these hold, read from the node itself and from SAM:

- The Docker user's daemon is running again, and root's Docker daemon is still stopped and
  disabled.
- The node reports `docker_mode_applied` as rootless with no `docker_mode_problem`, so placement
  takes it again.
- The Docker user's block on the cloud metadata service is in place again.
- The existing workspace starts, its uncommitted file is still there, and a chat in it answers.

Record the commands and results on the idea and in the Library; the PR that closes this item
links them.

## Acceptance Criteria

- [ ] Containment re-tested on a current build, switch off and on, with the results on the idea
      and in the Library only (the PR's live run gave no new evidence of the isolation benefit)
- [ ] The Docker user's block on the cloud metadata service shown live on a switch-on node, not
      only by tests and the agent's own check
- [ ] A Codex agent chat on a switch-on node: SAM tools, port forwarding and git push
- [ ] Network helper chosen from a measured comparison (`slirp4netns` was chosen from the GCP MTU
      finding, not from measurements)
- [ ] The node reboot check below passes
- [ ] Slice 2 merged: the devcontainer CLI and its host-side hooks run as the Docker user
- [ ] The workspace-to-workspace crossing on one node measured and written up
