# Original #3087: key-agent Node image digest

## Scope and preflight

Assigned original dependency maintenance, serially after #3086 shipped. Preserve original branch/history, normal merges; no force push, replacement PR, manual production deploy or weakened gates.

Classification: external-api-change, cross-component-change, security-sensitive-change, infra-change. Preflight completed before edits. Official documentation consulted: https://github.com/nodejs/docker-node/blob/main/README.md and https://nodejs.org/en/about/previous-releases . Node26 is LTS. Actual immutable old image5df7998 reports26.13.1; newc54438b reports26.14.0, Debian12/bookworm, USER65534. No major/distro migration or npm dependencies. Docker build succeeds, image sha256:057271213b3386abe3536e98b178a9d2b95aead56c7de6191597ea1638e0585e.

Data flow: deploy/selfhost/key-agent/Dockerfile invokes Node native TypeScript server.ts; compose runs state-owner nonroot UID, host network, read-only state, cap_dropALL/no-new-privileges. server.ts parses the framed raw TCP protocol, peer.ts verifies actual client UID through /proc/net/tcp, file provider unwraps bundle.ts AES-GCM, then server signs nonce-bound secret response with Ed25519. HTTP cannot request secrets. No cloud-init, VM agent, DNS/TLS or scripts/deploy change; no fresh VM provisioning gate matches the changed Dockerfile. Local actual image proof covers selfhost runtime; normal leased cloud staging provides separate regression evidence, not proof this selfhost image was deployed there.

## Research findings and implementation checklist

- [x] Reconcile full original PR feedback/checks/files/commits/threads/closing issues, all383 associations8pages, exact URL/full branch owners and queued/delegated duplicates, channel through567; associate original, no competing hold.
- [x] Normal merge current maince5d preserving original branch/history.
- [x] Confirm official runtime compatibility and actual old/new image versions; keep exact original digest-only change, no application/package/lock/privilege changes.
- [x] Frozen pnpm install, relevant key-agent/provider/service/version tests, actual Docker build and real image security/runtime proof.
- [x] Complete full selfhost tests and independent local security and task-completion review; publish durable evidence.
- [x] Request CodeRabbit once with complete candidate; record actual outcome and current full CI.
- [x] Normal leased staging deploy/exact commit/smokes/authenticated browser/observability/own cleanup/release pass.
- [x] Fresh feedback/ownership/release reconciliation, normal original merge, observe actual automatic production/basic smoke.

## Acceptance criteria

- New immutable image starts server.ts through native TypeScript and real framed healthcheck.
- Real allowed UID7103 receives signed nonce-bound decrypted fixture; other UID/root receive403, HTTP closed, signing key excluded.
- State-owner nonroot, no capabilities, no-new-privileges, read-only rootfs and loopback peer controls preserved.
- Only original Docker pin and this task differ from current main. Relevant tests/reviews/current CI/staging pass before merge; actual release distinguished from merge.

## Evidence

Frozen install exit0. Targeted key-agent-server/key-provider/key-service/versions tests127PASS/2 optionalSKIP. Actual image smoke /tmp/3087-image-smoke.mjs and .log PASS: native startup/healthcheck/real UID7103 signed secrets+nonce/no signing-key disclosure; UID1000/root403, HTTPclosed; UID1000stateowner/cap0/NoNewPrivs1/read-only. Own container/temporary synthetic state removed in finally. Initial smoke fixture called socket.end before peer lookup, making socket no longer ESTABLISHED; corrected fixture to keep connection open as actual runtime does, no production changes. Full selfhost suite pending. Hosted/lifecycle evidence remains pending and will be authoritative in PR body; task stays active.

Canonical pnpm selfhost:test passed all74files,1348tests with6optional skips after installing its standard metadata-proxy npmci prerequisite. Independent node_image_security PASS/no findings; node_image_completion local A/B/C/F PASS, D/E N/A/no gaps. Both preserve pending hosted lifecycle gates.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3087 merged on 2026-12-10 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 3 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3087's description and comments, not re-run here.
