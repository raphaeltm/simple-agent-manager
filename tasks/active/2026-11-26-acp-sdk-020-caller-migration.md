# ACP Go SDK 0.20 caller migration (#2997)

**Completed December9,2026.** Original reviewed headc4ed7dac9bc9fe8deaacb14c697eaec77a1bf88d and branch preserved. All implementation, review, CI, normal staging, actual VM, strict cleanup and actual production conditions passed. Final evidence below supersedes historical pending notes.

## Problem and research
The original two-file dependency bump does not compile. Official `coder/acp-go-sdk/MIGRATION_v0.20.md` retains schema 1.32.0 and Agent/Client interfaces but changes Meta, free-form JSON, optional update Patch fields, typed elicitation maps and int64 counters. Local go-specialist recommended implementing the bounded caller migration.

Impact: VM ACP handshake, message extraction/normalization, trusted-origin markers, provider classification, form callbacks, steering and usage parsing. Preserve all control-plane identity, cancellation, allowlist and retention behavior. No protocol/API product change or public docs update is needed. Configuration remains unchanged (Constitution X/XI). Classification: external-api-change, cross-component-change, security-sensitive-change.

## Checklist
- [x] Reproduce original compilation failure, inspect current head/reviews/checks and official guide; associate original branch.
- [x] Migrate production callers and scenario fixtures without changing SDK wire contracts.
- [x] Add wire-entry regressions for raw-output normalization, metadata, null/absent patches, raw JSON precision, integer bounds and typed form answers.
- [x] Reproduce and fix nested-schema restrictions lost by typed SDK decoding before host validation (six red wire-entry cases, then green valid/invalid controls).
- [x] Complete full Go race/vet/build checks and focused regression coverage (31 packages, 4,327 passing tests/subtests under race; final focused race run 26 cases).
- [x] Finish local Go/security/test/completion reviews and address all findings (HIGH typed-schema constraint loss and MEDIUM escaping bound fixed with red/green controls).
- [x] Push original branch; answer and resolve existing review; request CodeRabbit once (45822486025 failed known missing PAT; wait ended).
- [x] Current-head compile/smoke/integration pass. Sonar duplication in wire-form owner fixtures refactored through shared assertion helper; 28 focused race tests pass.
- [x] Inherit reviewed #2999 security prerequisite through main after actual release (production48147535293 passed on8c255e04); normal main51ac0ff0e integration45bdb7d2d is clean.
- [x] Fresh final-head CI/Sonar and Go vulnerability gate after main integration: CI48164446781/E2E48164446602 PASS; Sonar zero open/accepted/hotspots; Go vulnerability scan clean.
- [x] Normal exact-head staging48165073605 PASS; real fresh GCP VM32678/build21:18:10/Go1.26.11 heartbeat plus shell/tool/native form/usage proof PASS; strict workspace/node/project DELETE and GET404 cleanup PASS.
- [x] Original PR2997 merged335927 after all gates passed; actual production48191163751 verified exact SDK-containing61e8 and basic read-only APIhealthy/app200 smoke passed.

## Acceptance
VM agent builds with SDK0.20, existing tests and added wire regressions pass; unsupported form constraints cannot be erased before validation. Missing/null tool patches preserve existing behavior; existing explicit-empty snapshot limitation is separately tracked in SAM Idea01M8BXT4FEJHGYC7XZR9RT6XEG (both Go and project-data merge must change together). No weakening auth, schema validation or staging gates. Preserve original PR branch/history.

## Verification and blockers
Initial compilation reproduced with Go1.26.11. Focused new SDK regressions pass. Full/race results and reviewer outcomes recorded in original PR body before completion. Historical Nov26 header/WAF blocker is cleared: #3014 merged and #2999 own normal staging48122939844 passed Health Check and12smokes. SDK0.20 still needs its own normal final-head staging, fresh VM feature proof, cleanup and actual rollout. No duplicate human ask or inherited staging waiver.

## December8 current-main integration
Original5ba9061a normally merged main51ac0ff0e after actual2999release; source integration45bdb7d2d is clean. Go/test/constitution/completion and independent security integration reviews PASS; original raw-schema fail-closed and HTML-escaping fixes plus wire-entry rejection/valid controls retained. Go1.26.11 moduleverify/build/vet PASS; pinned govulncheckv1.6.0 no vulnerabilities. Fresh uncached full race suite at45bdb7d2d/428ab9 passed:4,493tests/subtests across31testedpackages,31testskips,zero failures. Counts above are historical for their earlier heads; new full CI, exact-head leased staging/realACP VM proof/cleanup and actual rollout remain pending. No source representation or global configuration changes beyond the reviewed migration.

## December8 Sonar finding reconciliation
Current428ab9 analysis passed its quality gate but reported five new go:S3776 complexity findings (AaIX4vAS8HMSoIOP8O2-, AaIX4u9g8HMSoIOP8O28, AaIX4u-m8HMSoIOP8O29, AaIX4vAn8HMSoIOP8O2_, AaIX4uZ38HMSoIOP8O27). Earlier zero-findings status was incorrect and is superseded. Extracted raw-output map decoding, synthetic-user persistence and three focused test assertion/decode helpers. Original malformed/object handling, allowlist/privacy, origin/first-message identity and every scenario assertion remain unchanged. Fresh local Go/test/constitution/completion and independent security reviews PASS;11focused race cases and Go1.26.11build/vet PASS. Full affected ACP uncached race suite PASS:1,327tests/subtests,22testskips,zero failures (79.505s). Fresh candidate CI/Sonar must still pass before release. No analyzer exclusions, assertions removed, configuration changes or gate waivers.

## December8 latest-main release candidate
Normally merged main1307e9aaf5d3897c7296bbb8dedaa7cc7e443c54 into the original SDK branch (clean source integration32678a44bc11f09bdcba091444a0e6ef27bfafc5). Inherited #3042SQLite1.63, #3010applied0271indexes and #3069strictteardown; SDK delta remains the same36files. ACP application/test source is unchanged from reviewedf0fb044ba. Fresh integration Go/test/constitution/completion and independent security reviews PASS; moduleverify/build/vet and pinned govulncheckv1.6.0 PASS/no vulnerabilities. Fresh uncached full Go race suite again PASS:4,493tests/subtests across31testedpackages,31testskips,zero failures.

Priorf0all actual CI tests passed, with final aggregate still queued at refresh. New candidate still requires its own full CI/review/Sonar reconciliation and normal final-head staging. Primary reservation withdrawal48163621867 is queued; secondary was independently free with empty queue at21:21, so reserve-only48164355547 was submitted while the earlier withdrawal waits for a runner. Neither operation deploys or allocates fixture resources; no owned primary lease exists and no holder is overwritten. New secondary workload-identity/catalog readiness passes:effective GCP2vCPU/4GB available,0nodes,signout200. Do not retain both reservations after withdrawal finishes. Actual preceding main production rollout must finish before SDK merge; own fresh VM ACP proof/strictcleanup and actual SDK rollout remain required.


## Final completion evidence — December9,2026

- Final source32678a44bc11f09bdcba091444a0e6ef27bfafc5; final original PR headc4ed7dac9bc9fe8deaacb14c697eaec77a1bf88d adds task evidence only. SDK delta remains36files; no protocol or configuration redesign.
- Final uncached Go race suite:4,493tests/subtests PASS,31skips,0failures across31packages; module verification, build, vet and pinned govulncheckv1.6.0 PASS/no vulnerabilities. Five Sonar complexity findings fixed through reviewed helper extractions, no exclusions or assertion weakening.
- [Full PR CI48164446781](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48164446781) and [both smoke variants48164446602](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48164446602) SUCCESS, all31checks terminalPASS/legitimateSKIP. Current Codex no findings, Sonar zero open/accepted issues/hotspots, original P1 finding replied and resolved. Local Go/security/test/constitution/completion reviews PASS. Trusted CodeRabbit request45822486025 failed known credentials/skip; wait ended under policy, no repeated request or human waiver.
- Own normal [staging2 deployment48165073605](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48165073605) SUCCESS, including container rollout, exact commit verification, health and smoke. Fresh GCP2vCPU/4GB VM ran expected32678/build2026-12-08T21:18:10Z/Go1.26.11, with healthy heartbeat before workspace admission.
- Real ACP proof23:06:37UTC: shell/tool outputSDK_2997_LIVE_OK and firstend_turn; native AskUserQuestion Alpha/Beta through real owner UI, Alpha submitted through normal Cloudflare API, interaction6bba2ee8-7a21-41dc-aa75-73cd73084712 delivery_confirmed/confirmed, Alpha response and secondend_turn;8usage updates. Screenshot evidence retained in project Library file01M9BYSKH1MBAX1RCC02V8K1C1 (private project evidence).
- Strict cleanup23:07:31UTC: workspace01M9BY7V6XKAG9XTX39M5C8MM5, node01M9BY3PAT9NBBNFE2FV7VS9KV and project01M9BY3M97EEBNT61NCGHD321V each DELETE success followed by GET404; owner signed out. Earlier readiness-only fixtures were likewise fully removed before each replacement; none counted as feature passes. Early lease release48183963016 SUCCESS/direct free queue; cleanup fallback cancelled.
- [Original PR2997](https://github.com/raphaeltm/simple-agent-manager/pull/2997) merged December8 23:12:43UTC as3359274073a7493c9ac10816e24894976f46371c. MainCI48184421954 and docs-only descendantCI48186374929 SUCCESS.
- Actual [production48191163751](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48191163751) SUCCESS including deploy and record. Exact61e8e09d6e33e6ca2d28dc3467232b6497e82b77 containing SDK verified00:14:00–11UTC. Runner public health403challenge recorded honestly; independent basic read-only normal-UA API200healthy/app200 at00:17:59UTC. No production lifecycle/provision/restart tests.

The explicit-empty snapshot limitation remains a separately preserved pre-existing coordinated Go/project-data follow-up, SAM Idea01M8BXT4FEJHGYC7XZR9RT6XEG. It was not introduced or weakened by the SDK migration. No remaining SDK release blocker.
