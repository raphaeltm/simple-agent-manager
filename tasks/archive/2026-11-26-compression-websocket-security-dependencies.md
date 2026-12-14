# Compression 1.20.5 and blocking WebSocket security dependency (#2999)

## Research and scope

Original compress-only bump failed Go Vulnerability Diff because existing Gorilla1.5.3 uses weak mask randomness (GO-2026-6278). Official advisory names v1.5.4-0.20240701034025-d67f41855da4 as first fixed. Preserve compression1.20.5; add exactly that security fix and patched x/net0.63.0/x/text0.44.0/x/sync0.25.0 transitives. Normal main merge preserves original history. No application source, configuration, or public contract changes. Classification: external-api-change, security-sensitive-change.

Reviewed upstream Gorilla14commits and compression1.20.5 changes against all callers. Existing zstd round-trip/hash/bounds/archive/secret-exclusion and WebSocket tests exercise actual behavior. Hashes validate actual compressed bytes, not cross-version deterministic output. Go1.26.11 baseline retained.

## Checklist

- [x] Reconcile original head, complete checks/reviews/comments/threads/files, ownership and duplicates; associate original PR.
- [x] Inspect actual failed job and official advisory; select first fixed commit and supported transitives.
- [x] go test -race ./...: 31 packages, 4338 tests/subtests pass, 31 skipped; no failures.
- [x] go vet ./...; go build ./...; go mod verify pass.
- [x] Repository-pinned govulncheck: No vulnerabilities found.
- [x] Local Go/constitution/completion and independent security review PASS; no findings.
- [x] Current-head CI, best-effort CodeRabbit request, all review findings addressed.
- [x] After existing header/WAF setup and #3014 runner proof, normal main merge, full checks, staging under lease, real VM compression/upload and WebSocket evidence, cleanup.
- [x] Merge with all applicable gates green; monitor actual rollout and basic read-only production health/version.

## Blocker and release conditions

Existing setup ask:01M86G5HPXQFHMAVENVXWPBACV and task01M84XXMBA4P3C39RR9EDKG9NV/#3014 own runner Cloudflare challenge. No duplicate fix, ask, lease overwrite or unchanged redeploy. Runtime staging is mandatory; tooling exception does not apply. Release this prerequisite before SDK2997, then inherit through main normally. Preserve original PR branch/history.

## 27 November integration checkpoint

Normal main merge `52a10661633a02883c7c8e9f5b6878c71efa8be4` inherits merged installation-key work #3019 (`2ca8bf2c038081f7dcd889f83fb082dc71b3b4b9`). Entire VM-agent tree is identical to the prior reviewed candidate; diff against main remains go.mod/go.sum plus this task. Independent Go/completion integration review PASS, no findings. Fresh mod verify/build/vet PASS and repository-pinned govulncheck reports No vulnerabilities found. Focused race verification is in progress; prior full-race evidence remains applicable to the unchanged tree. New-head CI must pass after push. CodeRabbit's previous failed request/skip is final for this unchanged implementation.

The key prerequisite is cleared, but #3014 runner-header proof and the canonical setup item's Rule2 VM ready/heartbeat proof remain outstanding. Do not deploy or allocate another VM into the unchanged challenge. Retain mandatory leased runtime staging, cleanup and sequential actual rollout gates. No task completion or merge readiness claimed.

## 1 December GCP prerequisite update

Fresh GCP VM ready/heartbeat, real ACP and cleanup are documented by original PRs #3031 and #3034 (final0a4e24cbc). Weekly coordinator also confirms primary staging GCP node01M8RKQ5CMTXAE4CXTWNTA2M1B reached running and was deleted at about10:50UTC. The prior blanket no-VM-until-Rule2 condition is superseded: Hetzner callback protection remains, but GCP permits bounded feature proof. Runner-health waiver ask01M8R81V4Q5376Y1TCTW1AQMZ6 remains open/unanswered; green applicable staging or a valid human waiver remains required for merge.

Normal main merge f4d3ec30d4eedbfa09d6e0619627230728ea63bd inherits main6f6b51eb2aa9aa543ab47dc3bf53ab69f49014d3. Entire VM tree540ebf3557193316b0b408f252a73b7817af138a is identical to prior reviewed candidate. Independent Go/constitution integration PASS, no code findings. Fresh local build/vet/focused race/current vulnerability scan are in progress. Original branch and history retained.

Plan: reserve free primary staging, deploy this exact candidate once for newly possible GCP proof, verify exact agent ready/heartbeat, real compression/archive/upload plus WebSocket behavior on one small GCP VM, then strict provider-confirmed cleanup and lease release. Do not disturb staging2 holder/queue (#3038/#3036) or #3037 cleanup. If the known unmerged #3038 bug loses provider identity, stop, retain evidence and report the node; do not allocate another VM. No source takeover, repeated unchanged expensive attempt, secret readback, gate weakening or new human ask. Current-head CI/reviews and actual sequential rollout remain required.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #2999 merged on 2026-12-08 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 3 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #2999's description and comments, not re-run here.
