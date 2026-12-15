# Retry transient container rollout reads

Task: 01M9A52R9VZZNT2HTE4ZB0TMYQ. Idea: 01M98ZB7DZ56ZPWS791PERRBEV.
Branch: sam/fix-one-transient-cloudflare-b0tmyq.

## Problem and preflight

Two production deployments failed on one Cloudflare container API 500 after Worker activation; rerunning recovered. PR #2722 introduced the fail-closed read gate. `createRolloutApi.request` throws undifferentiated errors; both polling catch sites terminate immediately. Existing deadline/poll timing is configurable. Snapshot reads remain fail-fast.

Classification: business-logic-change. No external API contract, workflow, runtime provisioning, credential or UI changes. Production evidence is in the source idea (read before implementation). Existing isolated SAM branch/workspace reused; main rejects direct task commits, so task is committed on this branch. Existing unrelated .codex/config.toml changes are preserved.

Plan: classify only transport failures, HTTP 429 and 500–599 as transient. Catch transient errors at each read boundary, record safe context, return incomplete, and retain deadline and pinned targets. Independent applications must all finish the current poll so terminal state errors cannot be hidden behind another app's transient error. Do not retry malformed JSON/schema or rollout failures. No new retry cap, timing constants, dependencies or secrets. Reuse configurable existing deadline.

## Checklist and acceptance

- [x] HTTP-boundary regressions: one mid-rollout 500, network error and 429 recover on both list and rollout reads.
- [x] Persistent reads fail at deadline with last error and last rollout context; bound final sleep.
- [x] 401/403 and invalid/failed/superseded/regressed rollout states fail immediately, including when another application has a transient read.
- [x] Implement typed transient reads and keep snapshots fail-fast; no raw network errors/bodies logged.
- [x] Update existing gate documentation to reflect retry behavior.
- [x] Run rollout tests, deployment typecheck and scripts/quality suite; relevant CI job green.
- [x] Local specialist reviews and completion validation.
- [x] Real staging deploy: gate completes; release lease. If only runner Health Check fails, leave ready PR held, report coordinator, complete task without merge.
- [x] PR/CodeRabbit/CI evidence recorded; idea note links PR.
- [x] If merged, monitor production completion before marking idea completed. Otherwise idea stays open.

## Post-mortem

What broke: one transient read aborted deploy after Worker was already live, skipping later artifacts/checks.
Root cause: #2722 treated all transport, HTTP and rollout state errors as terminal.
Class: transient external read errors conflated with invalid deployment state.
Why missed: tests covered HTTP rejection and normal polling separately, without recovery through the HTTP boundary.
Process fix: regression scenarios exercise real request classification, polling, deadline and terminal controls together; no new standing instructions needed.

## Final validation and handoff

- Original implementation failed 10 new recovery/deadline cases (44 controls passed). Body-stream recovery tests failed twice before separating body transport from JSON parsing. Removing the transient-type guard failed eight immediate-auth/unreadable controls; restored source exactly.
- Final rollout suite: 60/60; full deployment/installer suite: 12 files /292 tests. Deployment TypeScript check passed.
- Full scripts/quality rerun passed 80 files /1651 tests with two workers. Earlier local failures were ignored generated Mermaid chunks and one migration fixture hook timeout; the fixture passed alone (62/62), then the whole suite passed.
- Full local lint 23/23, typecheck 38/38 and build 19/19 tasks passed. Broad pnpm test hit the 540s ceiling with 40/41 tasks done and API unfinished; no broad full-suite success claimed.
- Both local specialist reviews ADDRESSED/PASS at f28ba7c5b142f7d207e83fed17a002244b7e9d02: task-completion/test engineering and constitution/documentation/correctness. They found the body-stream gap, fixed before final review. Remote Codex review had no findings; Sonar had zero new issues.
- Runtime candidate CI [48005306160](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48005306160) passed every selected job, including Validate Deploy Scripts. CodeRabbit label request at readiness ended in workflow startup_failure and explicit bot-user Review skipped; recorded without retriggering.
- Real [staging2 deploy48005439531](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48005439531/job/147270838880) deployed that runtime candidate. Worker upload passed07:01:49UTC; rollout gate passed07:01:55–07:07:52UTC; all three pinned rollouts completed at targets30,52,73. Deployed-commit verification passed07:08:54UTC through Cloudflare account API.
- The final Health Check was the ONLY failed step,07:08:54–07:13:56UTC. Its preceding runner health checks showed HTTP403 with cf-mitigated=challenge three times. Downstream smoke jobs were skipped. This exactly matches the task's explicit hold condition.
- Staging2 [lease-release run48008954882](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48008954882) succeeded; queue empty. No test VM was needed: no provisioning infrastructure changed; the task requested the real read-only rollout gate proof.
- [PR3062](https://github.com/raphaeltm/simple-agent-manager/pull/3062) stays READY and UNMERGED. [Hold comment](https://github.com/raphaeltm/simple-agent-manager/pull/3062#issuecomment-7509296108) records the release condition: staging runner Health Check must be unblocked (existing PR3014 decision). PR Shepherd handles the later merge and production rollout monitoring. This final evidence update changes only this task document; runtime code remains the reviewed/deployed f28ba7c5b candidate.
- Source idea has the PR link and staging/hold note; it remains OPEN until shipped. Production monitoring and idea completion are conditional on that later merge, not claimed here. Task remains in active directory because archive requires user confirmation.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3062 merged on 2026-12-08 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 0 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3062's description and comments, not re-run here.
