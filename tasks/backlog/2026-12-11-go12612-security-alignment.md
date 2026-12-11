# Go 1.26.12 security toolchain alignment

## Problem

Original dependency PR #3090 is blocked by reachable standard-library vulnerabilities fixed in Go 1.26.12. CI pins/asserts 1.26.11 with GOTOOLCHAIN=local. Align the existing supported 1.26 family across actual build paths; no Go 1.27 migration. Canonical Idea: 01M7T479B8HS7D7MEN2RZG127Z, Dec11 update 01M9HYCEC153CXV1PE8YV2NX2Q. Parent task retains #3090/#3091 and DNS x/net0.64 ownership.

## Research and preflight

- Classes: security-sensitive-change, infra-change, cross-component-change, docs-sync-change.
- Official release history lists 1.26.12 (Dec8) security fixes in mime, mime/multipart and net/http; 1.26 remains supported. A module go directive is a minimum, not proof of actual selected compiler (https://go.dev/doc/toolchain).
- Actual selected pins: five workflows, devcontainer, DNS/MX Docker builders and modules, VM module, CLI/quality-tool preferred compilers, installer bootstrap/acceptance, selfhost VM build image.
- VM go.mod is a release input; changing its floor rotates source identity before publishing different compiler bytes. Keep static/reproducible targets, immutable keys, digest mismatch refusal and legacy preservation (scripts/deploy/resolve-vm-agent-release.sh, publish-vm-agent-artifacts.sh).
- Retain builder Alpine3.24 to avoid an incidental builder OS migration. Official registry index for golang:1.26.12-alpine3.24 is sha256:f473c015711368d851c672cbbffac9492ca04923772cac4ca142e41a1c18f183; bookworm is sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff. Both amd64 config identities say GOLANG_VERSION=1.26.12/GOTOOLCHAIN=local.
- Official go1.26.12.linux-amd64.tar.gz checksum625e6b3f7170876645a980a9c5813c1bba8b3182ba2d06f002b8dcbb599b9f1f verified against downloaded archive and https://go.dev/dl/?mode=json&include=all.
- Trace: selected CI/installer/compiler + module -> static Makefile binary -> source release SHA immutable R2 key -> Worker required version -> fresh VM download -> heartbeat/access.
- No new abstraction, policy/authority/default changes, secret readback, suppressions or exploitability claims. Preserve historical incident examples. Existing canonical deploy.yml remains authoritative.

## Implementation checklist

- [ ] Align selected compiler pins/assertions/modules/builders/bootstrap and current docs to 1.26.12; preserve historical examples and module language minima where appropriate.
- [ ] Focused alignment contracts cover every selected compiler surface; installer rejects stale/new-family compilers; release identity rotates with module compiler floor.
- [ ] Verify actual 1.26.12 compiler, Go test/race/vet/build, image security/runtime and reproducible static builds; inspect vulnerability findings without suppression and coordinate any required graph changes with parent.
- [ ] Run relevant local lint/typecheck/test/build and context budget checks.
- [ ] Independent local Go/security/domain/completion reviews; resolve actual findings and persist PASS evidence.
- [ ] Full current CI, one best-effort CodeRabbit request at ready; normal leased exact-head staging, authenticated browser, fresh real VM heartbeat/access/version, unchanged24h/10 noise gate, strict cleanup.
- [ ] Coordinate serial merge; observe automatic production deployment and basic health/version; report evidence to parent/channel.

## Acceptance criteria

1. Actual compiler selections and contracts consistently choose 1.26.12, without unrelated Go1.27 or dependency migration.
2. New VM bytes have a new source-visible release identity; identical-source rebuilds match and immutable artifacts cannot be overwritten.
3. Focused alignment/negative compiler tests and real Go paths pass; all review, CI, staging/VM/noise/cleanup gates have evidence before merge.
4. Original #3090/#3091 remain parent-owned and untouched; parent receives prerequisite readiness and exact release evidence.

## References

https://go.dev/doc/devel/release; https://go.dev/doc/toolchain; original #3090 CI48733745051/job149809182785. Rules02,03,09,13,14,25,54,83.
