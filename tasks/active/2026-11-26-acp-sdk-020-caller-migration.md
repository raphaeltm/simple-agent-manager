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
- [ ] Fresh full latest-head CI/Sonar and Go vulnerability gate after main integration.
- [ ] Current prerequisite is clear: deploy exact final head under a valid lease, verify real VM ACP prompt/tool/form/usage behavior and cleanup. Header/WAF setup is cleared by normal staging evidence; do not retain the old hold.
- [ ] Merge only with every applicable gate green and verify actual rollout/basic production smoke.

## Acceptance
VM agent builds with SDK0.20, existing tests and added wire regressions pass; unsupported form constraints cannot be erased before validation. Missing/null tool patches preserve existing behavior; existing explicit-empty snapshot limitation is separately tracked in SAM Idea01M8BXT4FEJHGYC7XZR9RT6XEG (both Go and project-data merge must change together). No weakening auth, schema validation or staging gates. Preserve original PR branch/history.

## Verification and blockers
Initial compilation reproduced with Go1.26.11. Focused new SDK regressions pass. Full/race results and reviewer outcomes recorded in original PR body before completion. Historical Nov26 header/WAF blocker is cleared: #3014 merged and #2999 own normal staging48122939844 passed Health Check and12smokes. SDK0.20 still needs its own normal final-head staging, fresh VM feature proof, cleanup and actual rollout. No duplicate human ask or inherited staging waiver.

## December8 current-main integration
Original5ba9061a normally merged main51ac0ff0e after actual2999release; source integration45bdb7d2d is clean. Go/test/constitution/completion and independent security integration reviews PASS; original raw-schema fail-closed and HTML-escaping fixes plus wire-entry rejection/valid controls retained. Go1.26.11 moduleverify/build/vet PASS; pinned govulncheckv1.6.0 no vulnerabilities. Fresh uncached full race suite in progress. Counts above are historical for their earlier heads; new full CI, exact-head leased staging/realACP VM proof/cleanup and actual rollout remain pending. No source representation or global configuration changes beyond the reviewed migration.
