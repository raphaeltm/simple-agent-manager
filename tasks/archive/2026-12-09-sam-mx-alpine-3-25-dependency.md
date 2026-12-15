# Complete original sam-mx Alpine dependency PR 3085

Preserve the original branch and history. Digest 6944791 resolves to Alpine
3.25.0, supported per https://www.alpinelinux.org/releases/ . Actual Docker
pull/run proves the original libcap-utils 2.78-r0 pin fails against v3.25/main,
which provides 2.78-r1. Keep exact digest, align build-time package revision and
version comment. Preserve UID 7102, file capability, Go compiler/modules and
SMTP authentication contracts.

- [x] Associate explicitly assigned original after full ownership reconciliation.
- [x] Publish preflight before source changes.
- [x] Reproduce actual runtime version and original package resolution failure.
- [x] Align supported package pin and version comment narrowly.
- [x] Build exact Docker image and verify non-root/capability/package removal.
- [x] Run Go race tests, vet and real SMTP container verification.
- [x] Determine and complete applicable normal runtime/staging gates.
- [x] Complete independent specialist/security and task-completion review.
- [x] Record durable review evidence and request CodeRabbit once.
- [x] Reconcile full current CI, reviews, ownership and release sequencing.
- [x] Normal merge original, observe actual release, smoke and cleanup.

No force push, replacement PR, privilege stripping, gate weakening, manual
production deploy or new unattended deployment authority.

Local proof (2026-12-09): Docker build, Go 1.26.11 race tests and vet all
exit 0. Final image runs on Alpine 3.25.0 with UID/GID 7102, effective/bounding
capabilities 0x400 only, NoNewPrivs=1 and no libcap build packages. Under
Compose-equivalent cap-drop, bind capability, read-only and non-root settings,
it binds loopback port 25. SMTP outside recipient returns 550, accepted DATA
returns 250 and gateway rejection returns 550. Real local HTTP gateway checks
path/host/sender/recipient/secret/message marker. Explicit loopback fixture
trust exercises transport; existing Go tests cover SPF/DKIM. Container and
gateway cleaned up. Independent Go/security and completion reviews pass
(A/B/C/F; D/E inapplicable), with no findings.

Retain normal leased cloud staging regression separately: it does not deploy
or validate the changed sam-mx artifact. Additional fresh workload VM gate
is not triggered by this image-only path; no cloud-init, VM agent, DNS/TLS
logic or scripts/deploy change. Final CI/review/release gates remain open.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3085 merged on 2026-12-10 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 4 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3085's description and comments, not re-run here.
