# Instant container reported `baked_artifact_missing` once, shortly after a staging deploy

## Problem

An Instant (cf-container) session launched about three minutes after a staging deploy finished
failed at boot: the container logged
`{"event":"vm_agent_container_bootstrap_error","reason":"baked_artifact_missing"}` and the task
ended with "Container exited with unexpected exit code: 1". The bootstrap
(`apps/api/container-entrypoints/vm-agent-bootstrap.sh`) emits that reason only when
`/usr/local/bin/vm-agent` is not executable or `/etc/sam/vm-agent-version.json` is unreadable,
both of which the image bakes in (`apps/api/Dockerfile.vm-agent-container`).

A second Instant launch 20 minutes later, from the same deployed image, booted normally
(`vm_agent_container_bootstrap_ready`, artifact release `918f3b49…`). So the image contains the
files; the first container ran without them, or with a different image.

## Context

Found 2026-12-22 during staging verification of PR #3188. Staging (sammy.party) deploy of commit
`32882e56` completed 01:43:27Z (service job `cd92f79dd0f76aafb12d77e89a1b91b8`). Failed launch:
task `01MADPVVC89461VMCWA3HNJNE6`, workspace `01MADPVVYT3D3KBA3B9T98SV8S`, container
`01madpvvrfs7q2yqck12pcjep6`, bootstrap error at 01:46:45Z (container application
`a036915c-4782-424b-aab5-f7da986ef83f`, colo EWR). Successful relaunch: 02:07:25Z. The deploy is
documented to wait for container rollouts (`scripts/deploy/wait-container-rollout.ts`).

## Acceptance Criteria

- [ ] Determine which image the failed container ran (rollout state and image digest at 01:46Z)
      and why it lacked the baked artifacts
- [ ] If a launch can reach a not-yet-rolled-out or partial image, make the deploy wait cover it,
      or make the launch path retry `baked_artifact_missing` once instead of failing the task
- [ ] Surface the container's bootstrap error reason in the task's error message, not only
      "Container exited with unexpected exit code: 1"
