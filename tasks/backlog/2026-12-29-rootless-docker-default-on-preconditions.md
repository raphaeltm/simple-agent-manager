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

## Acceptance Criteria

- [ ] Containment re-tested on a current build, switch off and on, with the results on the idea
      and in the Library only (the PR's live run gave no new evidence of the isolation benefit)
- [ ] The Docker user's block on the cloud metadata service shown live on a switch-on node, not
      only by tests and the agent's own check
- [ ] A Codex agent chat on a switch-on node: SAM tools, port forwarding and git push
- [ ] Network helper chosen from a measured comparison (`slirp4netns` was chosen from the GCP MTU
      finding, not from measurements)
- [ ] A node reboot with the switch on: the user daemon is back, root's daemon stays off, the
      metadata rule is reapplied, and an existing workspace starts (unless shown before #3338
      merged; see its PR)
- [ ] Slice 2 merged: the devcontainer CLI and its host-side hooks run as the Docker user
- [ ] The workspace-to-workspace crossing on one node measured and written up
