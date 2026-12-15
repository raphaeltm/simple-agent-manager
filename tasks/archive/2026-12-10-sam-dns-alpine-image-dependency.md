# Original #3088: sam-dns Alpine image

## Scope and preflight

Assigned original dependency maintenance, serially after #3087 shipped. Preserve original branch/history, normal merges; no force push, replacement PR, manual production deploy or weakened gates.

Classification: external-api-change, cross-component-change, security-sensitive-change, infra-change, docs-sync-change. Preflight investigated before Dockerfile edits: new immutable digest6944791 is actual Alpine3.25.0; original Dockerfile still describes3.24 and pins build-time libcap-utils2.78-r0. Actual original build failed because3.25 supplies2.78-r1. Small adjacent fix updates exact package revision and comment; preserves original digest, Go1.26.11 compiler/module pins and application code. Official documentation https://alpinelinux.org/releases/ confirms3.25 supported; actual image apk policy confirms2.78-r1 in3.25/main. Public package webpage unavailable, direct actual image repository query used.

Data flow: Dockerfile builds staticCGO_ENABLED0 Go binary; actual container main.go loads config, sync.go requests authenticated paged loopback gateway, zone.go swaps records, handler.go answers public UDP/TCP, update.go admits only signed loopback TSIG ACME TXT updates. Actual image runs UID7104 with only NET_BIND_SERVICE, read-only rootfs and no-new-privileges. No DNS delegation/provisioning, TLS, cloud-init, VM agent or scripts/deploy change. Local actual image/runtime proof covers selfhost artifact; normal leased cloud staging is a separate regression gate and does not deploy this container. Existing archive tasks/archive/2026-11-21-selfhost-box-dns.md threat model reviewed: preserve authoritative-only/no recursion or transfer, TSIG restrictions, sync auth and resource caps.

## Research findings and implementation checklist

- [x] Reconcile full original PR feedback/checks/files/commits/threads/closing issues, all384 associations8pages, exact URL/full branch owners and queued/delegated duplicates, channel through571; associate original, no conflicting holds.
- [x] Normal merge current maina2f630 preserving original branch/history.
- [x] Confirm actual Alpine/package compatibility; reproduce original build failure then align exact libcap package revision/comment without application/compiler/module changes.
- [x] Frozen pnpm install, module race tests/vet/module verification, versions8tests, actual Docker build and real image DNS/security proof.
- [x] Independent local Go/security and task-completion review complete, findings addressed; durable evidence.
- [x] Request CodeRabbit once with complete candidate; record outcome/current full CI.
- [x] Provision one bounded fresh staging VM, verify heartbeat and access, then confirm own VM cleanup (mandatory DNS infrastructure gate; image-only scope is not an exception).
- [x] Normal leased staging deploy/exact commit/smokes/authenticated browser/observability/own session cleanup/release pass.
- [x] Fresh feedback/ownership/release reconciliation, normal original merge, observe actual automatic production/basic smoke.

## Acceptance criteria

- New immutable Alpine image builds with exact available libcap revision; build-only package removed, static DNS binary and UID7104 retained.
- Actual container binds low port53 with only NET_BIND_SERVICE/nonroot/no-new-privileges/read-only; native healthcheck works.
- Authenticated gateway fixture sync reaches real UDP/TCP authoritative answers; no recursion or AXFR; unsigned/public/nonchallenge updates refused, signed TSIG ACME TXT visible.
- Original pin plus minimal build compatibility/comment fix and task only differ from current main. Relevant tests/reviews/current CI/staging pass before merge, actual release distinguished from merge.

## Evidence

Original build /tmp/3088-build-original.log fails exact libcap2.78-r0 world constraint against actual3.25 repository2.78-r1. Corrected build /tmp/3088-build-final.log succeeds image sha256:334ba2962e0294bffad05688aca0d61d78a2975ac4ef71fcd6d8a0a15ff41ecc. Module go test-race/vet/modverify exit0, versions8PASS, frozeninstall exit0. No production Go changes.

Actual image proof /tmp/3088-image-smoke.py/log with /tmp/3088-probe.go: synthetic authenticated loopback gateway supplies192.0.2.44 app record; real UDP/TCP53 returns expected authoritative answer, external recursion and AXFR refused; unsigned/update-on-public/nonchallenge signed update refused; signed loopback TSIG ACME TXT accepted/visible. UID7104/capEff0x400/NoNewPrivs1/read-only retained, native healthcheck passes. Own container/gateway removed in finally. No external DNS records/resources changed. Hosted lifecycle still pending; task stays active.

Independent dns_alpine_specialist Go/security PASS/no code findings; dns_alpine_completion local A/B/C/F PASS, D/E N/A/no implementation gaps. Both correctly flag mandatory real-VM heartbeat/access/cleanup gate under rule13; it remains pending before merge. Local Docker proof is not a waiver.

Canonical pnpm selfhost:test terminalSUCCESS:74files1348testsPASS6optionalSKIP.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3088 merged on 2026-12-11 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 4 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3088's description and comments, not re-run here.
