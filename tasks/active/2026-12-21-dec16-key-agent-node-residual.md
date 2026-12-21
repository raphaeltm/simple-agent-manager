# Complete original December16 key-agent Node update

## Problem and scope

Original #3156 was administratively closed unmerged during the repository history restart. Port its immutable Node 26 patch pin onto accepted main d4645fb4991d307e517e23452ffe2a33853d4a95, preserving the original branch and history. This is the last of the 17 assigned originals; the preceding metadata pair shipped in #3186 with actual merged-main CI and CodSpeed success (cohort16/17).

## Research and preflight before implementation

- Change classes: external-api-change, infra-change, security-sensitive-change. Only the key-agent Dockerfile FROM digest changes. No API/UI/environment contract, source, image family, runtime/profile/resource default, UID policy or security boundary changes.
- Original head50a0d5532a9c7918359b738ab9ab9a679321097c remains closed/unmerged. Fresh450 associations across nine exhausted pages identify only this task as3156 owner; global12 peers/exact filtered owners0, comments4/reviews0/threads0 with all pages exhausted, no linked issues. Only open protected peer PRs3173/3175/3176; leave them untouched.
- Retained official Docker registry manifests/configs verified amd64/arm64 Node26.14.0 to26.15.0, same Debian bookworm base. Existing Node-baseline Idea01M8BZ9DZHRFZ3R7JDQBNZBGYS remains the coordination point; no major migration.
- Main and retained50a0 key-agent trees differ only at the intended FROM pin. Verify all14 manifest files (Dockerfile plus 13 TypeScript files) and exact executable applicability independently before carrying prior proof. Prior portable archiveSHA62718fb7beb253405f89cc4ed6cef12ad7a636a34e14e0c3f3acb94934a3e943, executableSHA8d6c23efd53826dd23137d83c44b504c0909357067947bfc3245513ad42027c6.
- Prior actual VM proof: exact Node26.15/UID65534, empty child environment, cleared groups/capabilities/no-new-privileges; six functional protocol/UID/crypto/nonce/refusal controls, separate root refusal, heartbeat/access, original-cookie session revocation and strict resource/tunnel/DNS cleanup plus normal release passed. This proves the exact executable and production sources, not production-image filesystem identity or real cloud KMS access. The original two-attempt episode is spent: no new VM/generic AUTH capture or budget reset.
- Prior50a0 added five CI cache-helper lines after a concrete Mailpit pull failure. Current main's actual Self-host Live Docker CI passed without that step. Keep this replacement narrow; preserve the historical repair/evidence in existing registry follow-up Idea01MA0963QJ18X0MTWM9922KJW3 rather than adding an unneeded CI change.
- Prior canonical24h/threshold10 noiseFAIL18 and root AUTH503 remain historical failures with unproven cause; telemetry403 remains a coverage gap. Require fresh canonical check and current staging/full smoke/cleanup, with no aging-out root-fix claim.
- Root AGENTS, /do, preflight, constitution, quality, persistence, task/review/staging rules apply. There is no deploy-specific AGENTS. No new configuration is needed. Production uses a separate owner-approved daily installation-service release; no emergency workflow or production service action.

## Implementation and acceptance

- [x] Port only the original Node digest and verify byte identity against retained50a0 and qualified manifest.
- [x] Frozen install, existing targeted key-agent/selfhost tests and type checking; normal full local quality suite.
- [x] Independent security/constitution and test-engineer review, including proof applicability; source/local completion review.
- [ ] Draft PR, exact head and PR feedback subscriptions; first complete candidate ready and one CodeRabbit request with observed outcome.
- [ ] Current normal installation-service staging deployment, exact deployment/agent verification, full standard smoke, canonical24h/10noise and strict own cleanup/release last. No additional VM.
- [ ] Final completion review PASS/ADDRESSED; all current-head CI and actual feedback resolved before normal squash merge with explicit clean body.
- [ ] Actual merged-main CI success; original3156 residual reconciliation and one supersession comment after duplicate check. Preserve all original branches/history. Cohort17/17 only after these gates.

## Evidence

Retained receipts: [prior cohort Library](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01M9Z544Z21VYN78JCS9MVXZP1), cohortCandidates3156. Runtime identity and historical failures remain separate from this candidate's new validation. Evidence files stay in the Library, never committed. Exact filesystem restoration is unverified.

Local verification: build19/19cached, lint23fresh(existing warnings/0errors), typecheck38/38cached, root41/41cached(API19302PASS8SKIP cached), fresh selfhost74files1349PASS6SKIP and selfhostTSC. All source/security/constitution/test/component-applicability reviewers PASS0; source completion ADDRESSED/PASS (13TS plusDockerfile count corrected before source commit). Current source83d5191bfc0ba5ff5a04f89b87176e061e62bffe has normal primary service job deb1051e5a8a40403f2edbf56d5deec5 running; full current runtime and final completion still pending. [Current evidence](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MAD6WZK15ZE8NZBXYSNS12VK).
