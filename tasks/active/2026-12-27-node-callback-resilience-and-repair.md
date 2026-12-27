# Node callback resilience and Operations repair

## Problem

An intermediary browser challenge is currently interpreted as node revocation, permanently stopping reporting while workloads keep running. A reachable silent agent needs authenticated credential repair. The production legacy node must remain untouched.

## Research and preflight

Classifications: business-logic-change, security-sensitive-change, infra-change; repair additionally cross-component-change and ui-change.

- `server/callback_terminal.go` trusts status alone. `health.go:startNodeHealthReporter` exits on its latch. Implement designed SAM error classification and real-loop regression controls.
- API `worker-core/src/errors.ts` already defines JSON error/message and status-specific error codes. Use this existing contract over HTTPS, without an API rollout prerequisite. This identifies the application response format, not a cryptographic signature.
- `config/config_load.go:loadCallbackToken` loads provisioning token/file. `health.go:setCallbackToken` refreshes memory only. Implement authenticated request-body delivery and durable storage for same host in PR 2.
- Existing `self_restart.go:handleRestartAgent` uses node-scoped management JWT validation. `operations-actions/executors.ts:restartVmAgent` is the established adapter. Extend that channel and Operations UI, preserving superadmin approval/audit.
- Reviewed workspace credential delivery rule 34 and `routes/machines.ts` machine-key renewal. Repair is delivery to the existing host: preserve bound callback generation, do not rotate a runtime generation or introduce enrollment trust.
- Production anomaly/timeline confirm Nov23 last heartbeat. Idea December27 note identifies Cloudflare HTML 403. Verify legacy code/startup and operator steps; do not execute recovery.

## Checklist

- [x] PR 1: strict status/code/JSON contract for node-wide terminal latch; sanitized diagnostics.
- [x] PR 1: bounded exponential retry cadence for transient identity failures and ready attempts.
- [x] PR 1: real heartbeat-loop HTML challenge vs genuine rejection discriminating pair; mutation proof.
- [ ] PR 1: docs, relevant checks, specialist reviews, fresh staging node through injected 403, annotated MP4, CI and CodeRabbit, merge and main CI.
- [ ] PR 2: authenticated credential body delivery, current-generation binding, atomic durable persistence, resume callbacks without workload restart.
- [ ] PR 2: Operations repair action next to restart with shared authorization, audit and UI.
- [ ] PR 2: auth, persistence, stale/in-flight callback and real-loop recovery tests, required specialist reviews, staging repair proof, visual audit, annotated MP4, CI and CodeRabbit, merge and main CI.
- [ ] Verify and write exact legacy operator recovery steps in existing idea; never run them.
- [ ] Read current edge protection state where authorized; verify official supported machine-traffic exemptions; no settings changes.
- [ ] Remove all task-created staging resources and release reservation.
- [ ] Report parent with merged PRs, staging proof, old-server recovery and owner-only actions; no inbox.

## Acceptance criteria

A non-SAM 403 cannot disown a node; genuine SAM rejection still stops all node callbacks. Retry cadence is bounded. An authorized Operations repair installs a valid scoped callback token durably and resumes a silent live host without touching workloads. Revoked/deleted/wrong-identity nodes cannot be repaired. Tokens never appear in diagnostics/evidence. Live staging proof uses fresh binaries and cleans up all test hardware. Agent changes rotate fleet required version and PRs state this.

## References

Rules 27, 34, 54 item13, 62, 72, 74; idea 01M8NWFD5J5RMWNJT79PR42N93.

## PR 1 evidence
Real-loop challenge regression failed on original code; genuine SAM403 control passed. Focused classification/ready/scope/config tests pass, including Go specialist repeated run (10 times). Security reviewer passed; Go reviewer low misleading ready-exhaustion diagnostic and trailing blank line fixed. Full Go and pnpm suites in progress. Mutation overlays verify each half independently without modifying production sources.

## Phase split
This PR changes response recognition and retry policy only. The remaining repair, Operations UI, legacy runbook and live evidence stay tracked here for PR 2; this overall task is not archived with PR 1. Staging and merge gates remain pending. Initial task-file push to main was refused by branch protection, so its commit is included here rather than bypassing protection.
