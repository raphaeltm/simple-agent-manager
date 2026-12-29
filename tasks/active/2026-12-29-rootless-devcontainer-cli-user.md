# Run the devcontainer CLI as the Docker user on rootless nodes (slice 2)

SAM task `01MAZ6XP1ND2393HN2B7GKEY84`, idea `01M4ER0YBMJ03NN592BYBY6VSR` (design note
`01MB03QJF3WZF72F436ATVPYTH`). Follows slice 1, PR #3338
(`tasks/active/2026-12-28-rootless-docker-rented-vms.md`). Design and probe evidence live on the
idea and in the SAM Library, not in this public file.

## Problem

On a node whose workspaces run on the Docker user's daemon (`vmWorkspaces.rootlessDocker`), the VM
agent still ran the devcontainer CLI as root, so a repository's `initializeCommand` and files a
devcontainer build or Compose file names were handled with root's permissions.

## Decision (coordinator, 2026-12-29, event 52431286)

Option A now: run the CLI as the Docker user with a built environment, and keep the host clone
root's, because the agent runs Git there at every start (`gitrepo.ConfigureInternalRemote`,
`initSubmodules`). An `initializeCommand` therefore cannot write in the repository on these nodes.
Option B (a writable top folder, `.git` staying root's) is idea `01MB0BV7W8SAPRQ62Z26CJPD12` and a
prerequisite for on-by-default, which is Raphaël's decision.

Conditions: a separate PR after #3338 merges; rule 42 tracking for the limitation; fail
understandably (boot log, build error and workspace error carry the sentence); fail closed (no
root fallback when the user lookup fails).

## Research findings

- SAM's own devcontainer has no `initializeCommand`.
- devcontainer CLI 0.93.0 writes scratch to `os.tmpdir()/devcontainercli-<user>` and reads
  `~/.docker/config.json`; nothing else under the user's home. The read-configuration merged
  configuration keeps `initializeCommand`.
- Go's `SysProcAttr.Credential` calls setgroups, which needs root, so the user-switch tests run as
  root in VM Agent Test's root step (`skipUnlessRequired` pattern).
- Every CLI call site goes through one builder: read-configuration, the repository `up` (with and
  without the image cache), the default and lightweight `up`.
- Files the CLI reads that the agent writes as root (the override config in the temp folder, the
  image-cache directory) must be given to the Docker user first. The default config in
  `/etc/sam` is 0644 and needs nothing.

## Implementation checklist

- [x] `devcontainerCLI` builder: root nodes unchanged; rootless nodes get the Docker user's ids,
      groups, built environment and `/` as working directory (`devcontainer_user.go`)
- [x] Fail closed: empty name, unknown user, uid 0 or unset `DOCKER_HOST` give an error and no command
- [x] Grant the override config and the image-cache directory to the Docker user
- [x] Boot log notice `devcontainer_cli_user` when the repository has an `initializeCommand`
- [x] Build error log and workspace error carry the notice when the build fails
- [x] Rule 42: idea `01MB0BV7W8SAPRQ62Z26CJPD12` cited next to the code; the limitation test is
      named `..._Pending01MB0BV7W8SAPRQ62Z26CJPD12`
- [x] Unit tests (unprivileged) and root tests, added to the CI root step
- [x] Each guard removed once; the intended test went red (credential, environment, fail-closed,
      boot log notice, build error prefix, error wrap, override grant)
- [x] Docs: `security.md` (Workspace Docker on rented machines), `admin-settings.md`
- [x] Review fix: `--no-lockfile` on rootless nodes for SAM's default configuration and for a
      repository without a committed lockfile; a committed one is still read
      (`devcontainerLockfileArgs`; fake CLI writes the lockfile like the real one)
- [x] Review fix: restored cache reachable by the Docker user (cache root opened to its group for
      passing only, ancestors checked) and granted read-only, root keeping ownership; root test
      through `PrepareWorkspace` with the CLI reading the cache as that user
- [x] Review fix: the build error log in the clone is replaced, not written through
- [x] Re-review fix: buildx locks the cache folder before importing it (and skips the cache with
      exit 0 if it cannot), so `index.json.lock` is created for the Docker user's group; an empty
      committed lockfile is treated as none
- [x] Review fix: docs list the whole built environment and keep the not-yet-re-tested caveat
- [x] Validator fix: root test for the lightweight path (a repository with no configuration):
      the `up` runs as the Docker user with `--no-lockfile`; reverting either turns it red
- [x] Validator fix: root tests for the credential-only override being readable, a restored cache
      the Docker user cannot reach being left out (one build, no `--cache-from`), and a link in a
      granted folder being refused with its target unchanged; each guard reverted turns only its
      test red
- [x] Review finding, pre-existing and outside the CLI change: which agent files on the node the
      Docker user can read. Details on idea `01M4ER0YBMJ03NN592BYBY6VSR`. Fixed separately in
      #3366 (agent state file modes), merged as 047d3fca2 and included in this branch
- [ ] MERGE-BLOCKING (coordinator decision 2026-12-29, event efa4c51e): live, discriminating
      check that the agent's state files are refused to the Docker user. This slice is the first
      change where something a repository controls runs as the Docker user on the host, so it is
      the first place the check can be shown live. Two staging builds on fresh switch-on nodes:
      this branch, which includes #3366, and a throwaway control build of this branch with
      047d3fca2 reverted, which is never merged and gets no PR. The check must pass on this
      branch and fail on the control. Method and results go on the private idea and in the
      Library only, not in this file or the PR. Do not merge before it passes
- [ ] Live staging run on a fresh node with the switch on, with a repository whose
      `initializeCommand` records its user and environment and tries to write in the repository;
      a repository with no devcontainer configuration booting the default workspace and answering
      a chat on the same switch-on node; and, as the control, the same repository on a node with
      the switch off, where the CLI runs as root and no Docker-user notice shows
- [ ] Local reviewers: go-specialist ADDRESSED (two rounds), security-auditor ADDRESSED (re-review
      clean) except the item above; task-completion-validator to run
- [ ] Staging run records the installed devcontainer CLI version, a successful build with
      `--no-lockfile`, and a real cache hit on a rootless node
- [ ] PR opened after #3338 merges; CodeRabbit requested; staging MP4; merge with the switch off

## Acceptance criteria

- On a rootless node the devcontainer CLI and `initializeCommand` run as the Docker user, with no
  agent environment variables beyond the built set (root tests; staging run).
- A rootless node whose Docker user cannot be resolved starts no devcontainer
  (`TestEnsureDevcontainerReady_RootlessNodeWithUnknownDockerUserNeverStartsTheCLI`).
- A root-daemon node behaves as before, with no notice
  (`TestEnsureDevcontainerReady_RootDaemonNodeShowsNoDockerUserNotice`).
- A repository with an `initializeCommand` on a rootless node shows the notice in the boot log, and
  a failing one carries it in the build error and the workspace error (root tests; staging run).

## Not tested

- Containment was not re-tested on this build; re-testing it is a precondition for on-by-default.
