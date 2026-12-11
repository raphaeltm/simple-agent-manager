# Egress fence Alpine 3.25 dependency (#3091)

## Problem and scope

Complete original PR #3091 while preserving its branch and history. Alpine 3.25 retains the old exact nftables pin, so the image cannot build; the adoption helper must remain aligned to the fence base. Serial release waits for #3090's separate provider-capacity gate. No infrastructure/default changes or gate waivers.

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
- [ ] Existing selfhost unit/contracts and Docker live helper/backup/adoption tests pass; retain any failed first attempts honestly.
- [x] Independent security/constitution/domain and implementation completion/docs PASS. Completion review required default-helper coverage: remove the adoption test override so real copy/digest/rollback use the changed default, and clarify the older source fixture comment. Final runtime completion remains pending.
- [ ] Durable PR evidence, one CodeRabbit request, current full CI.
- [ ] Normal leased exact-head staging, browser, fresh default VM heartbeat/access/version, unchanged canonical noise24h/10 and strict cleanup.
- [ ] Final completion validation; normal serial merge after #3090 release disposition, automatic production and basic smoke.

## Acceptance criteria

Image builds reproducibly with exact reviewed OS/package pins; helper-image invariant remains tested; fence enforcement and sticky loss behavior remain intact; all relevant reviews, CI and runtime gates complete before merge. Existing #2993 human hold is unaffected.

## Current validation

- Candidate image ID `sha256:5534f4222b14350fc48e885d27e20f014b1bb89f4bec4bd9c23cba6196a84a8d`; built from this Dockerfile, no cached canonical helper tag existed before the live run.
- Actual-image probe uses `buildFencePlan`/`renderFenceRuleset`, candidate image nft and fence.sh, independent container network namespace (NET_ADMIN, no external network): control UID65534 reaches live forbidden listener, UID7103 cannot; allowed lease20000 works. Flush-and-restore is detected by monitor; restored rules do not clear lost/check refusal. PASS. Initial probe expected absent httpd; corrected the test listener to the image's nc, with no product change.
- nftables 1.1.7 includes monitor changes, which makes the actual-image proof material: https://www.netfilter.org/projects/nftables/files/changes-nftables-1.1.7.txt .
- Broad selfhost unit/contracts: 74 files collected, 73 passed; 1346 tests passed, two pre-existing 5000ms bootstrap timeouts, six skipped. Unmodified affected bootstrap file rerun 9/9 PASS (18.25s). Both outcomes retained; no timeout relaxation.
- Scoped ESLint and `git diff --check` PASS. Full Docker live suite still running; current CI and all staging/release gates remain pending.
