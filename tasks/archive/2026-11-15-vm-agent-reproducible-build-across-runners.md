# Make the VM-agent build reproducible across runner images

## Problem

On 2026-11-14 at about 23:00Z GitHub moved `ubuntu-latest` from ubuntu-24.04 to ubuntu-26.04.
The VM-agent release key is content-derived (the last commit that touched `packages/vm-agent`, here
`ba3ba01ff`), so consecutive deploys must rebuild the agent byte-identically. The native linux/amd64
build in `packages/vm-agent/Makefile` does not set `CGO_ENABLED`, so it is cgo-enabled on an amd64
runner, and its bytes follow the runner's gcc/glibc. Unchanged source built on 26.04 differed from
the 24.04 artifact, and `scripts/deploy/publish-vm-agent-artifacts.sh` refused the upload. That
failed every staging and production deploy (staging run 43655924997, two attempts, existing
sha256 c0cb8210..., built sha256 6eda4320...).

The immediate unblock pins the deploy job to `ubuntu-24.04` (`sam/pin-deploy-runner-ubuntu-2404`).
That keeps builds identical but couples the release identity to an unstated runner choice, and the
cgo-linked amd64 agent also depends on the runner's glibc version for where it can run.

## Context

- `packages/vm-agent/Makefile` (`GOFLAGS`, `build-all`): arm64 is cross-compiled and already
  cgo-off by default; amd64 is native and cgo-on.
- `scripts/deploy/resolve-vm-agent-release.sh`: the release identity.
- `.claude/rules/74-proxy-signals-must-match-the-condition.md`: the content-identity design.

## Acceptance Criteria

- [x] The amd64 and arm64 agents build with `CGO_ENABLED=0` (or the reason cgo is needed is
      documented and the toolchain is pinned explicitly).
- [x] Building the same source on ubuntu-24.04 and ubuntu-26.04 yields identical bytes (CI check).
- [ ] The build environment that affects the bytes (Go version, cgo mode) is part of the release
      identity, so a toolchain change yields a new key instead of a refused upload.
- [x] Real VM provisioning on staging confirms the cgo-off agent works (DNS resolution, user lookup,
      PTY, ACP), and the deploy job pin can be removed.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation: shipped, with one criterion deliberately declined.

- **cgo off:** #3099 (merged 2026-12-10) builds every VM-agent target with `CGO_ENABLED=0`
  (`GO_BUILD_ENV` in `packages/vm-agent/Makefile`) and also removed the inherited `GO_VERSION`,
  `GOFLAGS` and `GOAMD64` inputs.
- **Identical bytes across hosts:** `scripts/ci/verify-vm-agent-reproducible-build.sh` runs in the
  VM Agent Test CI job. It builds through the real Makefile targets in three host environments and
  requires identical sha256 per architecture, which covers the runner-image case.
- **Real VM on staging:** #3099's staging2 and primary staging runs (48428003085, 48433247857,
  48437260308). The deploy job's `runs-on: ubuntu-24.04` pin was kept on purpose: the comment in
  `.github/workflows/deploy-reusable.yml` now says the VM-agent bytes no longer follow the runner,
  so moving it is a routine change.
- **Toolchain in the release identity: declined.** #3121 (2026-12-14) made the release a content
  hash of the build inputs and left the Go compiler version out of it on purpose. The `go.mod`
  floor (rule 54) rotates the release. A compiler-only change that alters the bytes makes
  `publish-vm-agent-artifacts.sh` fail the deploy closed instead of overwriting a release.
  go-specialist and security-auditor both accepted that in #3121.
