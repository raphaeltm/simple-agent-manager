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

- [x] Align selected compiler pins/assertions/modules/builders/bootstrap and current docs to 1.26.12; preserve historical examples and module language minima where appropriate.
- [x] Focused alignment contracts cover every selected compiler surface; installer rejects stale/new-family compilers; release identity rotates with module compiler floor.
- [x] Verify actual 1.26.12 compiler, Go test/race/vet/build, image compiler and source/binary security analysis, and reproducible static builds; parent keeps DNS graph ownership.
- [ ] Run relevant local lint/typecheck/test/build and context budget checks.
- [x] Independent local Go/security/domain/completion reviews; local implementation PASS, runtime completion gates remain below.
- [ ] Full current CI, one best-effort CodeRabbit request at ready; normal leased exact-head staging, authenticated browser, fresh real VM heartbeat/access/version, unchanged24h/10 noise gate, strict cleanup.
- [ ] Coordinate serial merge; observe automatic production deployment and basic health/version; report evidence to parent/channel.

## Acceptance criteria

1. Actual compiler selections and contracts consistently choose 1.26.12, without unrelated Go1.27 or dependency migration.
2. New VM bytes have a new source-visible release identity; identical-source rebuilds match and immutable artifacts cannot be overwritten.
3. Focused alignment/negative compiler tests and real Go paths pass; all review, CI, staging/VM/noise/cleanup gates have evidence before merge.
4. Original #3090/#3091 remain parent-owned and untouched; parent receives prerequisite readiness and exact release evidence.

## References

https://go.dev/doc/devel/release; https://go.dev/doc/toolchain; original #3090 CI48733745051/job149809182785. Rules02,03,09,13,14,25,54,83.

## Current validation evidence

PR #3111, first implementation b54abb3857347a09d49c948b1b8afd80c547351a. No original3090/3091 mutation. Main task-only push was rejected by GH013; tracking commit carried through this PR without bypass.

- Alignment red4/4 before implementation, green4/4 after. Final workflow/release contracts73, installer305, immutable artifact13 tests pass. Worker-to-real-DNS-binary19 tests pass. Context budget and no-secret-readback pass.
- Actual pinned govulncheck1.6.0 with Go1.26.12/GOTOOLCHAINlocal/currentDBDec10 passes the six-module repository source policy. DNS direct source analysis reports0reachable/0imported/10required-module-only findings. Conservative binary-symbol analysis flags10 advisories (oldx/net and json/v2), retained as evidence; no claim that images are vulnerability-free or advisories proven false positives. Parent retains DNSgraph patch in3090. Independent security followup confirms bounded supported-family scope.
- Official DNS/MX images built; extracted DNS binary reports Go1.26.12. Go vet/race/build pass for DNS/MX/CLI/optional-fields/vulnerability-tool. VM suite initially fails3 snapshot tests because inherited CODEX_HOME captured this live agent's state; rerunning the affected package with ambient harness config vars removed, no product change. Static reproducibility execution running.
- Root lint23/23 tasks and typecheck38/38 pass. Full root test/build running. Full quality scripts suite1757/1758 pass; one suite-selection test sees ignored generated marketing Mermaid chunks, rerunning after removing only ignored generated output. No unrelated code change.
- Independent Go/domain PASS; security/constitution PASS after stale mirror comment correction; completion/docs/test PASS for local implementation (runtime gates pending). Reviews do not certify CI/staging/VM/noise/cleanup.
- Primary staging reserve-only48737894271, own queue-head turn07:38:11–08:19:41. No deploy/VM/fixtures yet. Enabled platform Hetzner cloud-provider credential verified directly; no personal credential requirement.

## Candidate checkpoint

Independent completion review A/B/C localPASS, D/E not applicable, F runtime gates explicitly pending in PR3111. Local VM snapshot package clean-environment rerun passes221.492s/75%; other Go packages passed. Static three-environment reproducibility passes. Quality selection rerun73PASS, web failed-file rerun27PASS, final broad root test remains running. Local preflight and specialist-evidence parsers pass against the filled PR body. Implementation record archived at the /do candidate checkpoint; CI/staging/VM/noise/cleanup/release completion remains in the live PR body and .do-state, with no pending gate claimed complete here.
