# Original #3090: sam-dns library patch

## Scope and preflight

Explicit assigned original #3090, serial after #3088 actual release/basic smoke and verified #3089 closure. Preserve original branch/history, no force push, replacement PR, manual production deploy or resource/scheduling defaults change.

Classification: external-api-change, cross-component-change, security-sensitive-change, infra-change. Before implementation, fresh original b638a99 feedback/reviews/all thread pages/commits/files/full CI48164455197, all391 associations8pages, exact URL/branch owners and queued/delegated duplicates reconciled: no competing owner/hold. Associated original, normally merged current main982350 preserving shipped #3088 Alpine3.25 and Go1.26.11.

Primary upstream compare https://github.com/miekg/dns/compare/v1.1.73...v1.1.74 (read via official GitHub API): DNSSEC RRSIG Verify replaces suffix matching with IsSubDomain; go minimum1.26.0, transitive x/net0.63.0/x/sys0.50.0 plus x/sync0.23.0 checksum update. The initial candidate used Go1.26.11; the resumed candidate inherits the shipped Go1.26.12 alignment from #3111. This service is authoritative and does not call RRSIG.Verify, but consumes dns server/client/UDP/TCP/TSIG wire behavior, so exercise actual boundaries. No new application logic, APIs, settings, credentials or public docs contract. Existing docs remain accurate; this task/PR records dependency change. Constitution: exact module sums/config defaults retained, no new constants or infrastructure components.

Data flow: real image main.go LoadConfig → sync.go authenticated paged loopback gateway → zone.go atomic zone → handler.go public UDP/TCP; update.go accepts only signed loopback TSIG ACME TXT. Existing server/sync/zone/rate tests exercise real listeners/security and failure behavior. Actual image proof is separate from normal cloud staging (cloud does not install this selfhost DNS container). Archived tasks/archive/2026-11-21-selfhost-box-dns.md threat model and #3088 compatibility/runtime evidence retained: authoritative only, no recursion/transfers, signed restricted updates, bounded sync, UID7104/NET_BIND_SERVICE/read-only/no-new-privileges.

## Checklist

- [x] Reconcile ownership/feedback and official upstream changes; associate original and merge current main normally.
- [x] Go1.26.11 module verification/vet/race/build; inspect actual pinned dependency versions.
- [x] Frozen pnpm install and canonical selfhost suite; actual Docker build/image DNS/security proof and cleanup.
- [x] Relevant Worker-to-real-binary API DNS integration.
- [x] Refresh independent local Go/security/domain and completion reviews for the resumed candidate; both implementation reviews PASS; final premerge A/B/C/F PASS, D/E N/A.
- [x] Request CodeRabbit once at complete ready candidate (48733742243 startup_failure/Review skipped; best effort ended, no repeat).
- [x] Validated runtime candidate full CI49050722829 PASS; tracking-only successor requires its own current checks.
- [x] Normal staging49050906623/exact commit/smokes/authenticated browser and own fresh VM heartbeat/access/version/strict cleanup PASS.
- [x] Canonical unchanged24h/10 PASS23:12:59; own sessions/strict cleanup and lease release49052767049 PASS.
- [x] Fresh feedback/ownership/release gates; normal original merge03e3f15d; actual automatic production49181253528 and independent basic smoke PASS. Serial #3091 also merged and shipped.

## Acceptance criteria

- Exact library1.1.74 and required indirect updates build/run on shipped Go1.26.12; compiler alignment was separately shipped in prerequisite #3111.
- Real DNS public UDP/TCP serves authenticated synced records; recursion/transfers and unsigned/public/nonchallenge updates refused, signed loopback TXT accepted.
- UID/capability/read-only/no-new-privileges and healthcheck preserved; own local/staging fixtures removed.
- Current CI/independent reviews/staging/VM/noise gates pass; merge and actual release evidence distinct, original history preserved.

## Historical local evidence — initial Go1.26.11 candidate

Go1.26.11 module verification/vet/race suite/static build PASS; `go version -m` confirms dns1.1.74, x/net0.63.0, x/sys0.50.0 and CGO0. Frozen pnpm install PASS. Actual Docker build PASS image manifestdb6b0491bddb398ba3b35c41ff0219dbfaa477f84b9caaa13b190fb5565ed700.

Actual image smoke `.tmp/3090-image-probe.go`: authenticated loopback gateway fixture supplies192.0.2.44, real UDP/TCP port53 authoritative answer PASS; recursion/AXFR/unsigned/public/nonchallenge updates refused, signed loopback TSIG ACME TXT accepted/publicly visible. Native healthcheck PASS. Actual service UID7104/NoNewPrivs1; container read-only/all capabilities dropped except NET_BIND_SERVICE allowed; observed process CapEff0 in this Docker environment (do not claim effective400). Build retains file setcap; low-port listen proven without asserting host kernel's low-port restrictions. Own probe container removed in finally exit0, no external DNS/records/resources changed. Canonical selfhost suite PASS:74files1348tests6optionalSKIP, `.tmp/3090-selfhost.log`. Staged runtime/VM gates pending.

Independent completion review PASS locally/A/B/C/F,D/E N/A; task drift corrected and x/sync checksum scope recorded. Current full CI/staging/fresh VM/noise/release gates remain pending.

Worker-to-real-binary API DNS integration PASS4files24tests (`SAM_DNS_SIDECAR_TESTS=1`, `.tmp/3090-api-dns.log`); real sync13records/multiplepages→changedroute/deletion and recursion controls. APIdependencybuild and native boundary rebuild PASS.

Independent Go/security/domain review PASS, noblockingfindings; actualdiff/moduleminimum/authoritative+TSIGcontrols andprobeassertions reviewed. Results supplied via task evidence, not rerun by reviewer. Both localreviewers finished before staging.

## Resume after shipped security prerequisite

#3111 merged as aaf349f1a5dc9fa24694a31701522d8de32a3218 and actual automatic production 48748211151 succeeded. Independent basic smoke: API200/healthy and web200. Normal merge brings its aligned Go1.26.12 module/builder into this original branch; original history is preserved. Earlier Go1.26.11 evidence above is historical and does not establish resumed candidate clearance.

With actual Go1.26.12, pinned govulncheck1.6.0 and unchanged policy, the DNS1.1.74/net0.63 candidate already passes `pnpm quality:govulncheck-diff` (`.tmp/3090-go12612-before-net.log`). The old reachable stdlib findings are fixed by the compiler prerequisite. Nevertheless official Go advisory entries GO-2026-7051/7052 also list x/net fixed0.64.0; this original updates that indirect module to0.64.0 rather than retain the known affected module. No claim these module-only findings are reachable in this service. `go mod tidy` adds no other requirements; x/sys0.50 and x/sync0.23 checksums remain as required by DNS1.1.74. Official documentation: https://vuln.go.dev/ID/GO-2026-7051.json and https://vuln.go.dev/ID/GO-2026-7052.json.

Fresh local Go/module/race/build, policy, actual-image and Worker-to-binary checks are running. Independent reviews, full CI, normal cloud staging/browser/fresh VM/noise/cleanup and release remain pending. No new application behavior, defaults, deployment authority or infrastructure component.

Fresh resumed evidence: actual Go1.26.12 module verify/vet/race/static build PASS, binary metadata dns1.1.74/net0.64/sys0.50/CGO0. Pinned govulncheck1.6.0 final unchanged policy PASS (`.tmp/3090-go12612-net64-policy.log`). Docker build PASS manifest list7329130505fcdbeec5bc497e71b75107d397b0b86e849789962702d1ab462215. Fresh actual image authenticated gateway→UDP/TCP53 and all negative/TSIG positive controls PASS, native healthcheck PASS, UID7104/read-only/NoNewPrivs1/allowedNET_BIND_SERVICE with measured CapEff0; own container removed. Fresh Worker-to-binary integration PASS4files29tests (`.tmp/3090-dec11-api-dns.log`). Independent Go/security/constitution and completion/docs reviews both implementationPASS, superseding earlier FAILED security assessment after actual repair. Runtime/release completion remains pending. Canonical selfhost rerun still running with two bootstrap test failures under investigation; do not claim clean suite yet.

## Dec13 current-main verification

Original branch/history retained. Main `472c847c7` was merged normally in `cbac1a804b548f1e0076b64a82af252a31f02cb2`; the DNS implementation, image, go.mod and go.sum remain byte-identical to reviewed `0c8346bd`. Shipped #3113 is included; human-held #3116 is not imported. Fresh current CI and this candidate's own staging/VM checks are required.

Historical Dec11 cloud staging48752547863 and browser checks passed; the fresh default medium/nbg1 attempts01M9J7C3X4BHE6PT548Q8B0GZS and01M9J7DRRBTG12FVFK7P1HMJRQ failed with Hetzner412 before heartbeat. Both received strict cleanup, normal release48756456293 passed. Historical canonical noise passed then. Broad selfhost rerun recorded1346PASS/two existing bootstrap5000ms timeouts/six skipped; unmodified bootstrap file rerun9PASS. Preserve both outcomes.

Routine test-strategy policy1b930820 permits one supported disposable Hetzner small/fsn1 fixture for fresh heartbeat/access/version, with normal credential resolution and no saved provider/region/size/scheduling/concurrency/resource/profile defaults changed. Original3091 independently proved its own small/fsn1/cx23 heartbeat/access/version and strict cleanup on Dec13; that supports placement choice but is not this DNS candidate's runtime proof. Cloud staging regression is distinct from the actual DNS image UDP/TCP/TSIG/security tests already completed.

Canonical primary noise at Dec13 01:07UTC remains FAIL:11 session-verification503 errors over24h with threshold10 unchanged. The legacy checker telemetry endpoint returns403; the current documented telemetry endpoint works. Separate auth investigation ended without confirmed root cause or fix; its existing backlog/Idea remains open. Complete independent runtime checks under a normal lease, but do not merge until this shared gate actually passes. Original3091 remains open for that gate; both staging queues were released/free01:19:55UTC. Releases remain serial. No auth repair duplication, human-held PR mutation or manual production deployment.

## Completed current-candidate runtime evidence

Validated source head e705c70fbd1a1f953fc999e92eab10a4577e2c51: fullCI49050722829 and own normal staging49050906623 SUCCESS. Authenticated Playwright health/dashboard/project/settings200, pageerrors0; all3 screenshots viewed, no new layout regression. Sessions signout200 then protected401. Actual DNS/image/module sources remain byte-identical to reviewed0c8346bd; Go1.26.12 verify/vet/race/build PASS.

Own fresh node01M9PGM8RJP959KEE4MXDZHYMF, normal credential resolution/supported small/fsn1/actualcx23: create01:35:10.610 → realheartbeat01:37:51.313UTC, authenticatedsystem-info200 and D1 agentversion65bddfedd604f466e451d98ddc3ccd4dfb5fd6ce MATCH deployedrequiredbinding. agent_ready_atNULL recorded; no workspace/terminal or cloud-hosted selfhostDNS execution claimed. Actual selfhostDNS image/binary integration proof is separate above.

Strictcleanup PASS: DELETE200/GET404/listabsent/D1nodeabsent/workspaces0/errors0; retained deletion_finalized/explicit_terminal_proof01:38:06.657; tunnelb196afea-04f5-4c05-95aa-043ae937ba45 cleaned01:40:36.909/noerror; exact{nodeId}.vm.sammy.party DNS0; sessionrevoked. Normal lease release49052767049 SUCCESS. No owned fixture/session/lease remains.

## Current premerge assessment — Dec13 23:30 UTC

This section supersedes earlier pending runtime/noise statements; failed attempts above remain historical evidence. Independent final completion review (review3091_completion): A/B/C/F PASS for premerge implementation and technical acceptance; D/E N/A. No implementation gaps or new runtime testing required. Full completion remains pending actual merge and release.

Shared canonical `pnpm quality:observability-noise` actually PASS at23:12:58.833–23:12:59.960UTC, unchanged24-hour window/threshold10. Managed job `sx-4cfc05d1416f100bb974e021d622b815894dbdb2ac4c0b834a06303078510f06` exited0: repeated-errors and severity-mismatch D1 queries both executed, no query warning/skip/finding. Verified owner event25923c59-56b7-4679-a9b0-4941bad38155. Legacy Workers telemetry403 remains unavailable, not zero. Age-out PASS does not fix or identify the original503 cause; auth follow-up #3117 remains independently cleanup-blocked and relinquished first release slot.

Fresh reconciliation: all401 PR associations/9pages; originals uniquely owned by this task, exact URL/branch matches only auth peer's descriptive references (owns #3117), no queued/delegated duplicates. Full current checks/reviews/comments/all thread pages/files/commits contain no hold or unresolved finding. Current maincbc70d5 adds repository artifact cleanup and installer internal-repo fixes without changing these dependency inputs. Migration owner explicitly confirmed no merge hold on these already-staged candidates; existing automatic GitHub production release remains authoritative. No new staging deployment, production manual action or saved default change. Human #2993/#3116 holds retained.

Keep this record ACTIVE. Fresh tracking-only head checks, final feedback/ownership reconciliation, normal serial merge, actual automatic production deployment and basic health/version smoke remain required. Do not mark shipped or archive before release evidence exists.

## Completed release — Dec14

Original #3090 merged normally23:40:25UTC as `03e3f15d14f733ccc411fbd04ffbc4d04dee9909`, preserving branch/history. Tracking-only final head `f185471cbbcd8e76d15561f2cbc655dc705330e0` fullCI49178788433 SUCCESS; Codex no findings and Sonar0newissues/0hotspots. MainCI49180145125 SUCCESS. Actual automatic production49181253528 SUCCESS including deployment marker; rollout00:07:54 confirms exact merge commit at100%. Runner health403 is retained as a limitation; independent00:11:33 APIhealth200/healthy and app200 PASS. No full production flow or resource lifecycle ran.

All planned implementation, independent reviews, local image/binary/integration tests, own staging/browser/fresh VM/strict cleanup, canonical noise and serial release outcomes are complete. Historical failed and pending sections above remain chronology; this section is current. No owned fixture, session or lease remains. The final completion review and per-PR evidence are retained in the original PR description. This completed record stays in active under the task-tracking archive-confirmation rule; no implementation work is deferred.

Independent final task-completion review `review3091_completion`: **PASS**, A/B/C/F PASS; D/E N/A. Both exact automatic releases, rollout versions and independent basic smokes were inspected; no outstanding implementation or release gap. No new tests or archival action required.
