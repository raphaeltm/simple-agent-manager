# Egress fence Alpine 3.25 dependency (#3091)

## Problem and scope

Complete original PR #3091 while preserving its branch and history. Alpine 3.25 retains the old exact nftables pin, so the image cannot build; the adoption helper must remain aligned to the fence base. Releases remain serial; this DNS-independent candidate may precede #3090 after its own gates pass. No saved infrastructure default changes or gate waivers.

## Research

- Original head `1df5e38a8a659aff90eee515650405abd8c6de05` changes only the base to digest-pinned Alpine 3.25 (`69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc`).
- Actual CI 48167058633: deploy validation fails the existing helper-image equality test (`legacy-adoption.test.ts:293`); Docker live suite fails building the canonical helper (`rollback-cache-helper.live.test.ts:58`).
- Fresh original-image build reproduces apk failure: Alpine 3.25 offers nftables 1.1.7-r1, incompatible with exact world pin 1.1.6-r1. Retain an exact reviewed pin rather than removing version control.
- `DEFAULT_ADOPTION_HELPER_IMAGE` intentionally equals the fence base; update that existing constant with the same digest, preserving override support and actual copy/verification tests.
- `fence.sh` and rendered rules remain unchanged. Actual candidate-image nft syntax/application/monitor/latch behavior and helper operations need verification, not only a green build.
- Official sources: https://pkgs.alpinelinux.org/package/v3.25/main/x86_64/nftables ; the current official APK repository consumed by the pinned image provides direct package evidence. Web page fetch unavailable; Docker apk reproduction is authoritative for the build.

## Checklist

- [x] Reconcile all 393 association records/8 pages, exact URL/branch owners and queued/delegated duplicates; no competitor. Associate original #3091.
- [x] Reconcile full original GitHub head/checks/comments/reviews/all thread pages/files/commits; no human hold.
- [x] Merge current main normally into isolated original-branch checkout; no force push.
- [x] Reproduce original Docker build failure.
- [x] Align exact nftables pin to 1.1.7-r1 and helper base to the original Alpine 3.25 digest.
- [x] Candidate image build; Alpine 3.25.0 / nftables 1.1.7-r1; actual-image rendered-rules application, live control/blocked/permitted UID traffic and monitor flush-and-restore sticky latch PASS.
- [x] Existing selfhost unit/contracts and Docker live helper/backup/adoption tests pass; retain any failed first attempts honestly.
- [x] Independent security/constitution/domain and implementation completion/docs PASS. Completion review required default-helper coverage: remove the adoption test override so real copy/digest/rollback use the changed default, and clarify the older source fixture comment. Final runtime completion remains pending.
- [x] Durable PR evidence, one CodeRabbit request48782610019 startup_failure/Reviewskipped ended best-effort; validated source fullCI49047016393 PASS.
- [x] Normal source-head staging49047260813/browser/ownfreshVM/strictcleanup/release49050354749 PASS; actual unchanged canonical24h/10 PASS23:12:59.
- [x] Final technical acceptance PASS; normal serial merge e6de3647 after #3090 actual release, mainCI49183530652/automatic production49184884069/basic smoke PASS.

## Acceptance criteria

Image builds reproducibly with exact reviewed OS/package pins; helper-image invariant remains tested; fence enforcement and sticky loss behavior remain intact; all relevant reviews, CI and runtime gates complete before merge. Existing #2993 human hold is unaffected.

## Current validation

- Candidate image ID `sha256:5534f4222b14350fc48e885d27e20f014b1bb89f4bec4bd9c23cba6196a84a8d`; built from this Dockerfile, no cached canonical helper tag existed before the live run.
- Actual-image probe uses `buildFencePlan`/`renderFenceRuleset`, candidate image nft and fence.sh, independent container network namespace (NET_ADMIN, no external network): control UID65534 reaches live forbidden listener, UID7103 cannot; allowed lease20000 works. Flush-and-restore is detected by monitor; restored rules do not clear lost/check refusal. PASS. Initial probe expected absent httpd; corrected the test listener to the image's nc, with no product change.
- nftables 1.1.7 includes monitor changes, which makes the actual-image proof material: https://www.netfilter.org/projects/nftables/files/changes-nftables-1.1.7.txt .
- Broad selfhost unit/contracts: 74 files collected, 73 passed; 1346 tests passed, two pre-existing 5000ms bootstrap timeouts, six skipped. Unmodified affected bootstrap file rerun 9/9 PASS (18.25s). Both outcomes retained; no timeout relaxation.
- Scoped ESLint and `git diff --check` PASS. Corrected full Docker live suite passed19 files/289 tests after restoring documented workspace build prerequisites; the failed first environment setup remains recorded in the PR. Prior full CI48782582266 attempt2 passed; the fresh Dec13 composition requires current CI and runtime gates.

## Dec13 resumed verification plan

- Main472c847c7 merged normally into the original branch; original dependency implementation files remain byte-identical. This includes shipped native Codex runtime support from #3113 without importing human-held #3116.
- Test-strategy decision under policy1b930820: use one supported disposable Hetzner small/fsn1 fixture for the fresh candidate. The earlier medium/nbg1-only restriction was agent-written. No saved scheduling, concurrency, resource, profile, provider, region or size defaults change. The gate requires fresh heartbeat/access/version and actual image/helper behavior; it does not prescribe a native SKU.
- The #3116 owner reports a recent successful small/fsn1/cx23 fixture with heartbeat, real chat/files/Git and strict cleanup. That is supporting placement evidence, not this PR's proof; this candidate still requires its own normal leased deployment and bounded fresh fixture.
- Fresh canonical primary observability at Dec13 00:20UTC failed with11 session-verification503 errors over24h (threshold10). Preserve the canonical gate and coordinate with separate auth repair owner01M9PBTXBRQVST6K3YGY4G0BEH before deployment; no threshold, timeout or auth weakening. Managed check exit1; Workers telemetry403 remains explicitly unavailable. No deployment or fixture has started.
- Prior exact65ec4c staging48846840088/browser/noise and strict failed-node cleanup passed, normallease release48852968088 passed. They remain historical evidence, not clearance for the Dec13 candidate.

- Fresh composition check after the main merge: four selfhost files passed,156 tests passed and three skipped (159 collected). Format and diff checks passed.

## Adjacent Caddy live-fixture repair

- [x] Inspect failed CI49045214997/job150860937007 rather than blindly retrying:18/19 Docker files passed,107 tests passed and182 Caddy tests skipped after setup failed. Caddy could not bind43765, already used by the celld stub.
- [x] Trace the existing allocation path: five sequential freePort calls release their reservations individually, allowing immediate kernel reuse. Reuse existing private batch allocation through one named caddyRoutePorts helper called by the real beforeAll. No timeout or product change.
- [x] Deterministic existing kernel model reproduces the original strategy: one distinct port where five are required (one failed/three passed); batch strategy passes and releases all five reservations.
- [x] Focused composition tests: five files passed,160 tests passed and three skipped. Final actual Caddy live fixture passes all182 tests on the named helper. ESLint, formatting and diff checks pass. Own Docker containers and volumes absent after the live run.
- [x] Independent test/domain/constitution review and implementation completion review pass. Final runtime completion remains pending.
- [x] Source-head fullCI49047016393 and own normal leased staging/browser/VM/noise/cleanup PASS.
- [x] Tracking-only successor checks, final acceptance and normal serial release completed; exact final head89ee60fb.

The separate auth investigation ended without a confirmed root cause or symptom fix. Its historical evidence is preserved, and its owner cleared normal lease use. Complete independent runtime gates after CI, while retaining the canonical11-over10 noise failure as a merge blocker; do not turn evidence-preservation coordination into an indefinite deployment hold.

## Completed current-candidate runtime evidence

Validated source head30d3561176a74b7b578d8e69a6f02211a6dad112: fullCI49047016393 SUCCESS (actual Caddy182/182); own normal staging49047260813 SUCCESS with real smoke. Authenticated Playwright health/dashboard/project/settings200/pageerrors0; all3 screenshots viewed, no new layout regression. Verification sessions signedout200 then protected401.

First small/fsn1 node01M9PF3P8W9E03S73ZG4F8783N was incorrectly accessed by the temporary harness before heartbeat; systeminfo503 is NOT a passed runtime trial or proved boot regression. Corrected one replacement01M9PF99YKCP28ZNSQK7PXNXXR used normalcredentialresolution/small/fsn1/actualcx23: create01:11:42.803 → actualheartbeat01:14:27.051UTC; systeminfo200 and D1version65bddfedd604f466e451d98ddc3ccd4dfb5fd6ce MATCH deployedrequired. agent_ready_atNULL recorded; no workspace/terminal claimed. Real image/nft/helper tests are separately documented above.

Both fixtures strictcleanup PASS: DELETE200/GET404/listabsent/D1nodeabsent/workspaces0/errors0; replacement deletion_finalized/explicit_terminal_proof01:14:39.156; tunnel18cbe228-1ccd-49d1-9151-70060bee92b0 cleaned01:15:50.343/noerror; first tunnelb19d7efd cleaned01:10:44.580/noerror; correct exact{nodeId}.vm.sammy.party DNS0 forboth (supersedes preliminary wrong vm-{id} lookup). Session signout200→401. Normal lease release49050354749 SUCCESS; no owned fixture/session/lease remains.

## Current premerge assessment — Dec13 23:30 UTC

This section supersedes earlier pending runtime/noise statements; failed attempts above remain historical evidence. Independent final completion review (review3091_completion): A/B/C/F PASS for premerge implementation and technical acceptance; D/E N/A. No implementation gaps or new runtime testing required. Full completion remains pending actual merge and release.

Shared canonical `pnpm quality:observability-noise` actually PASS at23:12:58.833–23:12:59.960UTC, unchanged24-hour window/threshold10. Managed job `sx-4cfc05d1416f100bb974e021d622b815894dbdb2ac4c0b834a06303078510f06` exited0: repeated-errors and severity-mismatch D1 queries both executed, no query warning/skip/finding. Verified owner event25923c59-56b7-4679-a9b0-4941bad38155. Legacy Workers telemetry403 remains unavailable, not zero. Age-out PASS does not fix or identify the original503 cause; auth follow-up #3117 remains independently cleanup-blocked and relinquished first release slot.

Fresh reconciliation: all401 PR associations/9pages; originals uniquely owned by this task, exact URL/branch matches only auth peer's descriptive references (owns #3117), no queued/delegated duplicates. Full current checks/reviews/comments/all thread pages/files/commits contain no hold or unresolved finding. Current maincbc70d5 adds repository artifact cleanup and installer internal-repo fixes without changing these dependency inputs. Migration owner explicitly confirmed no merge hold on these already-staged candidates; existing automatic GitHub production release remains authoritative. No new staging deployment, production manual action or saved default change. Human #2993/#3116 holds retained.

Keep this record ACTIVE. Fresh tracking-only head checks, final feedback/ownership reconciliation, normal serial merge, actual automatic production deployment and basic health/version smoke remain required. Do not mark shipped or archive before release evidence exists.

## Completed release — Dec14

Final tracking-only head `89ee60fb01ac3e36545bda80d2e1f2af3604ee4c`: fullCI49178793178 attempt1 had18files/288tests PASS and1file/1test FAIL. The final repeated sealed-default fixture reload request failed with UND_ERR_SOCKET(other side closed) at381→352; migration and file-removal assertions had passed and the next reseal/reload test passed. The fixture, migration, key-agent and runtime-secrets inputs were byte-identical to the validated baseline. After actual job-log and input inspection, ONE unchanged-head failed-jobs rerun (attempt2) SUCCESS; no source, assertion, timeout or retry-policy change. Both outcomes remain recorded. Codex no findings; Sonar0newissues/0hotspots; no unresolved review finding.

Original #3091 merged normally00:13:06UTC as `e6de3647e06052b5a5327e653ed386563d010e2b`, after #3090 actual release/basic smoke. Branch/history retained. MainCI49183530652 SUCCESS; actual automatic production49184884069 SUCCESS including deployment marker. Rollout00:32:41 confirms exact merge commit at100%. Runner health403 is retained as a limitation; independent00:36:29–30 APIhealth200/healthy and app200 PASS. No full production flow or resource lifecycle ran.

All planned implementation, independent reviews, real image/enforcement/helper/Caddy tests, own staging/browser/fresh VM/strict cleanup, canonical noise and serial release outcomes are complete. Historical pending/failed sections above remain chronology; this section is current. No owned fixture, session or lease remains. Final completion review and per-PR evidence are retained in the original PR description. This completed record stays in active under the task-tracking archive-confirmation rule; no implementation work is deferred.

Independent final task-completion review `review3091_completion`: **PASS**, A/B/C/F PASS; D/E N/A. Both exact automatic releases, rollout versions and independent basic smokes were inspected; no outstanding implementation or release gap. No new tests or archival action required.
