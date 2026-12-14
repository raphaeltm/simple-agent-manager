# ACP Go SDK 0.20 caller migration (#2997)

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
- [x] Fresh full latest-head CI/Sonar and Go vulnerability gate after main integration.
- [x] Current prerequisite is clear: deploy exact final head under a valid lease, verify real VM ACP prompt/tool/form/usage behavior and cleanup. Header/WAF setup is cleared by normal staging evidence; do not retain the old hold.
- [x] Merge only with every applicable gate green and verify actual rollout/basic production smoke.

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

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #2997 merged on 2026-12-08 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 3 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #2997's description and comments, not re-run here.
