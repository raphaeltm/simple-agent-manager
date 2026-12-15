# VM Agent Integration: npm missing from the devcontainer Node feature

## Problem

`TestIntegration_InstallAgent_Devcontainer_WithNodeFeature`
(`packages/vm-agent/internal/acp/install_integration_test.go`) fails in CI with
`Error: Cannot find module '/usr/local/share/nvm/current/bin/npm'` (Node.js v22.23.4) when it
checks that npm is present from `ghcr.io/devcontainers/features/node:1` on
`mcr.microsoft.com/devcontainers/base:debian`. Both references float, so an upstream feature or
image release can change the result without a repository change.

## Context

Seen twice on 2026-11-05 on the live-steering draft PR (#2536, CI runs 41978096615 and
41982747882). That branch does not touch the test or its fixtures. The same job passed on
`main` at 2026-11-05T01:49Z (run 41951127872), so the change is likely upstream.

## Acceptance Criteria

- [x] Reproduced the exact missing-module error: NVM runtime symlink replacement races the unawaited devcontainer CLI login-shell probe. The layout itself is valid; the path briefly disappears.
- [x] Disable the unused probe and pin base/feature/Node/NVM inputs; keep real npm and installer checks.
- [ ] Post-merge release gate: confirm VM Agent Integration on main; tracked in PR #3140 and the parent task until complete.

## Resolution — PR #3140

CLI 0.80.2 can return from `up` while its default login-interactive-shell environment probe still runs. Sourcing NVM with `NVM_SYMLINK_CURRENT=true` does `rm current && ln ... current`. A direct npm exec can reach Node after the script path disappears. Real NVM switching reproduced the exact CI MODULE_NOT_FOUND five times among 150 probes; a controlled barrier on the real removal made npm fail while held and work after release.

The fixture sets `userEnvProbe: "none"`, which returns before starting the competing shell while preserving lifecycle hooks. Base filesystem and feature digests, Node22.24.0 and NVM0.42.0 are pinned. The unused floating pnpm install is disabled. Baseline/pins-only passes were not taken as proof of the fix.

Final fixture:10/10 under concurrent root validation load. Removing npm from the built fixture makes the existing prerequisite fail before the production installer, preserving discrimination. Local Go/test specialist and task-completion reviews passed. Implementation is archived in this PR; main CI/production release confirmation remains tracked as a post-merge gate rather than claimed complete.
