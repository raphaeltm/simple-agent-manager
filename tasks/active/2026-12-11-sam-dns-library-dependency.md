# Original #3090: sam-dns library patch

## Scope and preflight

Explicit assigned original #3090, serial after #3088 actual release/basic smoke and verified #3089 closure. Preserve original branch/history, no force push, replacement PR, manual production deploy or resource/scheduling defaults change.

Classification: external-api-change, cross-component-change, security-sensitive-change, infra-change. Before implementation, fresh original b638a99 feedback/reviews/all thread pages/commits/files/full CI48164455197, all391 associations8pages, exact URL/branch owners and queued/delegated duplicates reconciled: no competing owner/hold. Associated original, normally merged current main982350 preserving shipped #3088 Alpine3.25 and Go1.26.11.

Primary upstream compare https://github.com/miekg/dns/compare/v1.1.73...v1.1.74 (read via official GitHub API): DNSSEC RRSIG Verify replaces suffix matching with IsSubDomain; go minimum1.26.0, transitive x/net0.63.0/x/sys0.50.0 plus x/sync0.23.0 checksum update. Candidate module stays go1.26.11. This service is authoritative and does not call RRSIG.Verify, but consumes dns server/client/UDP/TCP/TSIG wire behavior, so exercise actual boundaries. No new application logic, APIs, settings, credentials or public docs contract. Existing docs remain accurate; this task/PR records dependency change. Constitution: exact module sums/config defaults retained, no new constants or infrastructure components.

Data flow: real image main.go LoadConfig → sync.go authenticated paged loopback gateway → zone.go atomic zone → handler.go public UDP/TCP; update.go accepts only signed loopback TSIG ACME TXT. Existing server/sync/zone/rate tests exercise real listeners/security and failure behavior. Actual image proof is separate from normal cloud staging (cloud does not install this selfhost DNS container). Archived tasks/archive/2026-11-21-selfhost-box-dns.md threat model and #3088 compatibility/runtime evidence retained: authoritative only, no recursion/transfers, signed restricted updates, bounded sync, UID7104/NET_BIND_SERVICE/read-only/no-new-privileges.

## Checklist

- [x] Reconcile ownership/feedback and official upstream changes; associate original and merge current main normally.
- [x] Go1.26.11 module verification/vet/race/build; inspect actual pinned dependency versions.
- [x] Frozen pnpm install and canonical selfhost suite; actual Docker build/image DNS/security proof and cleanup.
- [x] Relevant Worker-to-real-binary API DNS integration.
- [x] Independent local Go/security/domain and completion reviews; findings addressed, durable PR table.
- [ ] Request CodeRabbit once at complete ready candidate; current full CI.
- [ ] Normal leased staging deploy/exact commit/smokes/authenticated browser; mandatory fresh real VM heartbeat/access/version/strict cleanup.
- [ ] Canonical unchanged observability gate and own sessions/lease cleanup.
- [ ] Fresh feedback/ownership/release gates, normal original merge, actual automatic production/basic smoke; then serial #3091.

## Acceptance criteria

- Exact library1.1.74 and required indirect updates build/run on declared Go1.26.11; no compiler/runtime/application upgrade bundled.
- Real DNS public UDP/TCP serves authenticated synced records; recursion/transfers and unsigned/public/nonchallenge updates refused, signed loopback TXT accepted.
- UID/capability/read-only/no-new-privileges and healthcheck preserved; own local/staging fixtures removed.
- Current CI/independent reviews/staging/VM/noise gates pass; merge and actual release evidence distinct, original history preserved.

## Local evidence

Go1.26.11 module verification/vet/race suite/static build PASS; `go version -m` confirms dns1.1.74, x/net0.63.0, x/sys0.50.0 and CGO0. Frozen pnpm install PASS. Actual Docker build PASS image manifestdb6b0491bddb398ba3b35c41ff0219dbfaa477f84b9caaa13b190fb5565ed700.

Actual image smoke `.tmp/3090-image-probe.go`: authenticated loopback gateway fixture supplies192.0.2.44, real UDP/TCP port53 authoritative answer PASS; recursion/AXFR/unsigned/public/nonchallenge updates refused, signed loopback TSIG ACME TXT accepted/publicly visible. Native healthcheck PASS. Actual service UID7104/NoNewPrivs1; container read-only/all capabilities dropped except NET_BIND_SERVICE allowed; observed process CapEff0 in this Docker environment (do not claim effective400). Build retains file setcap; low-port listen proven without asserting host kernel's low-port restrictions. Own probe container removed in finally exit0, no external DNS/records/resources changed. Canonical selfhost suite PASS:74files1348tests6optionalSKIP, `.tmp/3090-selfhost.log`. Staged runtime/VM gates pending.

Independent completion review PASS locally/A/B/C/F,D/E N/A; task drift corrected and x/sync checksum scope recorded. Current full CI/staging/fresh VM/noise/release gates remain pending.

Worker-to-real-binary API DNS integration PASS4files24tests (`SAM_DNS_SIDECAR_TESTS=1`, `.tmp/3090-api-dns.log`); real sync13records/multiplepages→changedroute/deletion and recursion controls. APIdependencybuild and native boundary rebuild PASS.

Independent Go/security/domain review PASS, noblockingfindings; actualdiff/moduleminimum/authoritative+TSIGcontrols andprobeassertions reviewed. Results supplied via task evidence, not rerun by reviewer. Both localreviewers finished before staging.
