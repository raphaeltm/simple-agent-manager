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

## The Daemon Restart On A New Docker Version (Condition For Updating The Agent In Place)

`setup.sh` restarts the Docker user's daemon when an installed node gets a different pinned
docker-ce or containerd.io version (`replaces_installed`, 8043f6100). This cannot happen today and
was not shown live: the pins are compiled into the agent binary, nothing sets the
`SAM_ROOTLESS_DOCKER_VERSION` / `SAM_ROOTLESS_CONTAINERD_VERSION` overrides, and a rented VM never
replaces its agent binary in place. It becomes reachable with an in-place agent update on a
switch-on node, or a pin override set on the agent's unit.

Before SAM updates the agent in place on a switch-on node, run this path live: an installed
switch-on node with a running workspace, then the new pin. The user daemon's config strips
`live-restore`, so the restart stops every workspace container on the node and running chats are
interrupted until their workspaces are recovered. Pass: afterwards the running daemon reports the
new pin, the node reports no `docker_mode_problem`, and the workspace starts again with its
uncommitted file.

## Acceptance Criteria

- [ ] Containment re-tested on a current build, switch off and on, with the results on the idea
      and in the Library only (the PR's live run gave no new evidence of the isolation benefit)
- [ ] The Docker user's block on the cloud metadata service shown live on a switch-on node, not
      only by tests and the agent's own check
- [ ] A Codex agent chat on a switch-on node: SAM tools, port forwarding and git push
- [ ] Network helper chosen from a measured comparison (`slirp4netns` was chosen from the GCP MTU
      finding, not from measurements)
- [ ] The node reboot check above passes
- [ ] One live run on a switch-on node with a build that contains a31755cfc (runtime files written
      as the container user): the project's runtime files land in HOME owned by the agent's user,
      including when finding the container user through `devcontainer read-configuration` fails
      and the agent falls back to the image's metadata. Merging #3409 showed this in code only
- [ ] Before any in-place agent update on a switch-on node: the daemon restart above shown live
- [x] Slice 2 merged: the devcontainer CLI and its host-side hooks run as the Docker user (#3409,
      squash 15503eca4)
- [ ] An `initializeCommand` can write in the repository on a switch-on node (option B, idea
      `01MB0BV7W8SAPRQ62Z26CJPD12`)
- [ ] The workspace-to-workspace crossing on one node written up (measured in #3338's staging2
      run: the second workspace reaches the first's port from the workspace and from a nested
      container, in both modes)
- [ ] A default-workspace chat on GCP with the switch on (#3338 showed GCP with docker-in-docker
      and Hetzner with a default workspace)
- [ ] The owner's local forward used live on a switch-on node (covered by
      `TestWorkspaceNetworkCarriesEveryContainerDial` only)
- [ ] A preview URL to a Compose service on a switch-on node (#3338's run did not record which
      port its preview URL targeted)
- [ ] SAM tools answer in a chat after sleep and wake, and after suspend and resume, on a
      switch-on node
- [x] A running chat resumes after a VM agent restart on a switch-on node. #3351 was replaced by
      #3391; slice 2's staging run (#3409, 2026-12-30) restarted the agent on a switch-on node and
      the chat continued in the same devcontainer
- [ ] Container logs through the journald `CONTAINER_NAME` path on a switch-on node (#3338 read
      them through `docker logs`)

## Review Findings Left Open By Slice 2 (#3409)

The final reviews of #3409 (go-specialist, security-auditor, and the coordinator's own read, all
at e8aafbd39) found nothing CRITICAL or HIGH. The switch stays off, so these are conditions for
turning it on rather than blockers for that merge. Security details are on idea
`01M4ER0YBMJ03NN592BYBY6VSR`, not here.

- [ ] MEDIUM: the boot log reports a restored devcontainer image before the read grants run, and a
      failed grant drops the cache with only a warning in the agent log (`restoreDevcontainerCache`
      logs, `runRepoDevcontainerUp` grants, both in `devcontainer_cache.go`). Reason: a user sees
      "Using the stored devcontainer image" for a build that ran without it
- [ ] MEDIUM: the buildx lock fix (`grantLockFileToDevcontainerUser`) is covered by a fake buildx
      only. Reason: buildx skips a cache it cannot lock and still exits 0, so only a live build
      shows whether the restored image is imported (see "Not tested" in #3409)
- [ ] LOW: the lock file is created 0660; check whether 0640 is enough for buildx. Reason: the
      smallest write grant that works
- [ ] LOW: the test that leaves out the cache asserts no grant, but not that a restore that should
      happen does. Reason: a passing test could mean the restore never ran
- [ ] LOW: no test shows the Docker user can read SAM's default devcontainer configuration
      (`bootstrap.go`, default config path). Reason: a repository without a configuration depends
      on it
- [ ] LOW: `devcontainerLockfileArgs` reads `cfg.Docker` without the nil check
      `devcontainerUserFor` has. Reason: the same configuration must not panic in one helper and
      not the other
- [ ] LOW (two items): hardening of the Docker user's group checks and of the permissions set on
      the cache's parent folder (security-auditor, details on the idea). Reason: defence in depth
      before the switch is on by default
- [x] LOW: `architecture/security.md` says the files the CLI reads are made "readable, not
      writable" by the Docker user's group, but the restored image's empty `index.json.lock` is
      group-writable (`grantLockFileToDevcontainerUser`). Reason: the docs must say what the code
      does. Corrected in #3409 itself: `security.md` now names that one group-writable file
- [x] LOW: the in-app description of `vmWorkspaces.rootlessDocker`
      (`admin-settings-vm-docker-definitions.ts`) still said devcontainer setup commands on the
      machine run as root; since #3409 the devcontainer CLI and `initializeCommand` run as the
      Docker user. Reason: admins read that text when they turn the switch on. Corrected in the
      one-sentence follow-up PR to #3409 (#3422)
- [ ] LOW: `guides/admin-settings.md` says the other repositories "build as before"; that was not
      shown for a repository that sets `updateRemoteUserUID` on a switch-on node. Reason: an
      unverified claim in user docs
