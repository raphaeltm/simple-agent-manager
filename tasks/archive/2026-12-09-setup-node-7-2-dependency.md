# Complete original setup-node 7.2 dependency PR #3078

Assigned serial dependency maintenance task 01M9C2ACY0M7JQ6ZD1JEM33M6W; original https://github.com/raphaeltm/simple-agent-manager/pull/3078 . Preserve original branch and commit 6e32dd7d3220977755073896683d9cb686c59020, normal merges only. Preceding #3077 shipped via automatic production 48279017335 on main342111e96041ca47e00037387929e1e2ca2f639f, basic production API healthy200/app200 at 10:35:07 UTC.

## Research and preflight

Classification: external-api-change, security-sensitive-change (workflow action dependency). Official release: https://github.com/actions/setup-node/releases/tag/v7.2.0 ; immutable pin 8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce. Official compare v7.1.0...v7.2.0 contains six commits: manifest API rate-limit fallback to public raw manifest, exclusion of prereleases from latest/current/node aliases, opt-in allow-alpha (default false), GitHub token instead of mirror-token for GitHub endpoints, handlebars and undici dependency updates. Action runtime remains node24; SAM workflow node-version remains 22, pnpm9.15.9, existing cache settings, permissions and token inputs unchanged. No mirror or alpha input is introduced. No secret readback/decryption/copying, deployment policy, production authorization or GitHub mechanism change is authorized.

Normal merge of current main retains already shipped work. Effective diff against main is exactly 47 setup-node SHA/comment replacements across 22 workflows; an exact textual transformation check passed. The original task description's 32-file count is superseded by fresh GitHub/current-main evidence. Root AGENTS is nearest (no .github/AGENTS); routing, no-secret-readback, workflow/deploy quality and review gates apply. No public API/configuration/feature behavior changes; docs-sync N/A beyond this task/evidence.

## Checklist and acceptance criteria

- [x] Reconcile complete current GitHub head/checks/reviews/comments/all thread/file/commit pages, linked tasks, all 375 association records across eight pages, exact URL/branch active owners and queued/delegated duplicates; associate original before work. Explicit assignment and predecessor relinquishment supply authority.
- [x] Inspect official upstream source/release and actual workflow consumers; preserve inputs, Node22, pnpm, cache, permissions, secrets and deployment mechanisms. Exact 22-file/47-pin-only check, YAML parse of all changed files and diff whitespace check pass.
- [x] Frozen pnpm install passes; no-secret-readback scans 356 files / 70,133 lines with zero findings, zero legacy reads and zero invalid markers.
- [x] Existing workflow/deploy/secret-policy contract suites pass: six files, 385 tests (deploy reusable, staging permissions, automatic production queue, deployment hardening, teardown and secret readback), 2026-12-09 10:37:59 UTC.
- [x] Execute the immutable upstream dist action locally with a scrubbed environment and no credentials: cold download selected stable Node22.23.5 and cached it; second invocation reused that tool-cache entry. Both exit0. Action runtime node24, default allow-alpha false. Local GitHub Actions cache service was unavailable and explicitly skipped; actual hosted-runner pnpm cache is checked by PR CI rather than claimed locally.
- [x] Independent local workflow/security specialist and task-completion review pass; address every finding and record durable Specialist Review Evidence on original PR.
- [x] Push original branch normally, obtain current full CI and actual hosted setup-node/cache behavior, request CodeRabbit once at materially ready state through trusted label/workflow; reconcile all actual feedback.
- [x] Determine applicable staging gate from pin-only configuration scope and independent review. No application/VM implementation changed, so do not allocate VM fixtures merely for action pins. If normal leased staging execution is needed to exercise changed deploy action, retain both-queue/lease/cleanup gates without altering deployment authority.
- [x] Fresh ownership/feedback/release audit; normal serial merge and observe actual automatic main CI/release as applicable. Never dispatch manual production deployment without Raphaël's approval.

## Verification limits and remaining work

Local action execution exercised the actual immutable dist artifact with Node22 selection/download and warm tool-cache behavior, without a GitHub token or secret. It does not certify GitHub-hosted cache access or deploy workflow execution. Current full CI and specialist reviews remain required. No runtime, resource, profile, concurrency or scheduling override was introduced. Existing production workflows remain canonical until the separately owned migration is adopted; no deployment policy transition is inferred here.

## Completed hosted and staging verification

- Source candidate 2b73fecd34644d4bf694075aa3f200f6c9ed4f10: independent local security/workflow and task-completion reviews PASS, including completion follow-up after actual staging. No findings. Original commit/history retained.
- Full CI https://github.com/raphaeltm/simple-agent-manager/actions/runs/48283847180 attempt 2 SUCCESS; Installer Artifacts 48283847210 SUCCESS. Attempt 1 failed only PR Evidence wording for official documentation; the official URL was correct, live body wording was fixed and both local evidence validators passed before exactly one failed-only rerun. No code or gate change.
- Hosted Code Quality job 148233347766 confirms immutable setup-node 8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce, Node22.23.5 and successful pnpm-cache restore/primary-key hit. Local tool-cache proof is distinct from this hosted package-cache proof.
- CodeRabbit requested once through coderabbit-review at 10:42:14 UTC; trusted label workflow 48283845964 ended startup_failure and the bot later reported Review skipped / Bot user detected. Best effort ended immediately; no retry, direct mention, waiver or human-review label.
- One normal leased staging2 deployment https://github.com/raphaeltm/simple-agent-manager/actions/runs/48284839217 succeeded at exact source head 2b73fecd3. New setup-node action, deployed-commit verification (11:05:13 UTC), health check (11:05:14), setup-node post action and smoke job passed. Actual smoke log: 12 passed, 1 optional skipped. No application/VM implementation changed, so no new VM/UI/auth fixtures were allocated.
- Independent Node public fetch at 11:14:48–49 UTC: staging2 API HTTP200/status healthy and app HTTP200. Earlier Python requests returned403; exact cause unproven, retained rather than called an outage.
- Canonical unchanged pnpm quality:observability-noise passed at 11:14:53–54 UTC, 24-hour window/threshold10, both persisted D1 queries successful. Managed job sx-1b2580ecedaf9763b71e6fd8407fc82e431792655e91dc3cc8945110cbe44852 exited0. Workers Telemetry remained unavailable403; no telemetry coverage claim.
- Normal staging2 lease release https://github.com/raphaeltm/simple-agent-manager/actions/runs/48289589355 succeeded; readback at 11:17:21 UTC confirmed holder null, free true and empty queue. Cleanup PASS; no resource/auth fixtures were allocated.

This final evidence update changes only this task record; workflow/action inputs and staged implementation are unchanged. Reconcile fresh full CI on the evidence-update head before merge. Keep this task active until the original merges and the actual automatic release/basic production smoke is observed. No manual production deploy is authorized.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3078 merged on 2026-12-09 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 1 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3078's description and comments, not re-run here.
