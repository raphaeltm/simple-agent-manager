# VM agent build: disable cgo for reproducible bytes

SAM task: 01M9EG768W70495PKNF48EGD0B. Branch: `sam/vm-agent-build-reproducible-8egd0b`.

## Problem

The staging2 installer takeover rehearsal (2026-12-09) stopped at `publish-agent-artifacts`:
`Refusing to overwrite immutable VM-agent artifact .../7adca9aa.../vm-agent-linux-amd64`.
Same source, VERSION and BUILD_DATE, different bytes. The Actions amd64 binary is built natively
with cgo on (gcc present), so it is dynamically linked and its bytes follow the host toolchain.
The installer builder runs on a different base image and produces different bytes.

## Research findings

- Every VM-agent build goes through `packages/vm-agent/Makefile` targets: `build-linux-amd64`,
  `build-linux-arm64` (deploy-reusable.yml), `prepare-container` -> `build-linux-amd64` (Instant image),
  `build-all` (installer-engine.ts, installer-artifacts.yml, installer-builder-bootstrap-fit.sh).
  Only `prepare-builder` (sam-builder) set `CGO_ENABLED=0`.
- Local reproduction: native build is `dynamically linked, interpreter /lib64/ld-linux-x86-64.so.2`;
  the same build with no usable C compiler fails (pre-fix), i.e. outcome depends on host.
- cgo users in the dependency graph: only stdlib `net` and `os/user` (plus runtime/cgo). No `import "C"`.
  SQLite is `modernc.org/sqlite` (pure Go).
  - `os/user` is pulled in only by `archive/tar` (`FileInfoHeader` Uname/Gname lookup). Pure-Go
    lookup reads `/etc/passwd`/`/etc/group`; nodes and the Instant image use local accounts only.
    A failed lookup leaves names empty (tar ignores it); `contextcollect` clears them anyway.
  - `net`: on Linux Go already prefers the pure-Go resolver unless nsswitch/resolv.conf need cgo.
    Ubuntu nodes resolve through the systemd-resolved stub in /etc/resolv.conf; Instant image is
    Debian bookworm-slim (`hosts: files dns`). arm64 binaries already ship cgo-off.
- `test` target uses `-race`, which needs cgo: CGO_ENABLED must be per build recipe, not exported.
- Release key: Makefile is a release input of `resolve-vm-agent-release.sh` (not excluded), so the
  merge commit becomes a new release; no existing immutable object is overwritten.

## Checklist

- [x] `CGO_ENABLED=0` on build, build-all, build-linux-amd64, build-linux-arm64, prepare-builder
- [x] Regression script `scripts/ci/verify-vm-agent-reproducible-build.sh` (three hosts-like envs, sha256 equal, no ELF interpreter) wired into CI vm-agent job and path filter
- [x] Update comments: Makefile GOFLAGS block, deploy-reusable.yml runs-on, rule 54 §3b
- [x] Release key rotates: branch commit resolves as its own release (`origin/main` = `7adca9aa`); no existing R2 object is overwritten
- [x] Fleet-rotation side effect stated in PR #3099
- [ ] Staging (evidence recorded in PR #3099): fresh VM heartbeats with new agent version, workspace + agent session work, Instant session works, published amd64 object static

## Acceptance criteria

- amd64 and arm64 binaries are statically linked (no PT_INTERP) regardless of host compiler or caller `CGO_ENABLED`.
- Builds from different paths and environments produce identical sha256.
- CI fails if cgo re-enters the build.

## Review

- task-completion-validator: PASS (LOW/MEDIUM notes only).
- go-specialist: no CRITICAL/HIGH; copy robustness, pipefail-safe greps and sam-builder coverage fixed in 97fa920b.

## Second host input found on staging

The staging2 deploy published static binaries, but their sha256 differed from a local build of the
same release for both amd64 and arm64. The embedded `sysinfo.GoVersionBuild` came from
`GO_VERSION ?=`; every GitHub workflow exports `GO_VERSION: '1.26.11'` for setup-go, so Actions
embedded `1.26.11` and any other builder `go1.26.11`. Fixed: `GO_BUILD_VERSION := $(go env GOVERSION)`,
`unexport GOFLAGS`, and `GOAMD64=v1 GOARM64=v8.0` pinned. The check now varies `GO_VERSION`, `GOFLAGS`
and `GOAMD64` across environments; deleting each guard alone turns it red.
