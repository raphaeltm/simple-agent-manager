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
- [ ] Run rollout tests, deployment typecheck and scripts/quality suite; relevant CI job green.
- [ ] Local specialist reviews and completion validation.
- [ ] Real staging deploy: gate completes; release lease. If only runner Health Check fails, leave ready PR held, report coordinator, complete task without merge.
- [ ] PR/CodeRabbit/CI evidence recorded; idea note links PR.
- [ ] If merged, monitor production completion before marking idea completed. Otherwise idea stays open.

## Post-mortem

What broke: one transient read aborted deploy after Worker was already live, skipping later artifacts/checks.
Root cause: #2722 treated all transport, HTTP and rollout state errors as terminal.
Class: transient external read errors conflated with invalid deployment state.
Why missed: tests covered HTTP rejection and normal polling separately, without recovery through the HTTP boundary.
Process fix: regression scenarios exercise real request classification, polling, deadline and terminal controls together; no new standing instructions needed.

Validation: original implementation failed 10 new recovery/deadline cases (44 controls passed). After fix, full installer-engine config passes 12 files /289 tests. Deployment-script tsc passes. Quality suite running.
