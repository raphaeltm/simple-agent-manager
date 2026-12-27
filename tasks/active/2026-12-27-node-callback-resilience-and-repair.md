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

PR1 changes response recognition and retry policy only. The remaining repair, Operations UI, legacy runbook and live evidence stay tracked here for PR 2; this overall task is not archived with PR 1. Staging and merge gates remain pending. Initial task-file push to main was refused by branch protection, so its commit is included here rather than bypassing protection.

## PR2 implementation notes

- Node-management bearer route validates replacement callback claims and the locally bound generation. Per-node successful repairs are serialized and rate-limited; genuine workspace/session revocations remain separate from node suspension.
- Regular heartbeat refresh now persists the private credential file. A local revision fences both old rejections and old refreshes, even if an identical credential was redelivered.
- Node and ACP loops pause without exiting; separate message/error reporter suspension preserves bounded queues. The action does not restart workloads.
- Existing encrypted workspace callbacks were keyed by the boot credential. Pin that exact derived key before replacing the callback file; migration 23 stores a key fingerprint so loss/mismatch fails visibly. Instant and own-machine paths are excluded. Debug package uses an explicit events/metrics allowlist and omits the new key and session DB.
- Verified with the actual August persistence source compiled at 8fb41939e: old encrypted write → new constructor and migrations → authenticated repair → reload file → new constructor → workspace credential still decrypts. Unit tests cover missing/unreadable/invalid/mismatched private key; default CI also exercises the legacy format API.
- Token-flow reviewers were asked to challenge the key design. Map author agrees no additional process exposure but proposes degraded startup/reissue on key loss instead of a hard startup failure; coordinator requires PR2 held until that tradeoff is resolved. No unapproved discard/regeneration is implemented.
- PR1 overall task stays active; two-PR workflow intentionally keeps remaining acceptance criteria open.

PR2 review corrections: reporter attachment and repair now share one node transition
lock; stale HTTP rejection/refresh results are fenced by local revision even on
identical redelivery. Durable heartbeat refresh validates signed identity/lifetime
and generation before writing. Workspace terminal wake signals remain authoritative.
The Operations executor positively requires managed VM class and rechecks the
canonical runtime incarnation as well as provider/generation before delivery.
Focused API approvals/executor tests: 66 passed. Controlled attachment/repair
queued-delivery tests, runtime persistence boundaries and degraded startup passed.
Mutation overlays proved failures when bootstrap availability, ciphertext-write
protection, durable refresh validation, reporter serialization or stable startup
key use are removed. Source files were not mutated by those proof runs.

Parent selected minimal degraded startup following both token-flow peer reviews:
missing/mismatched private key does not abort node management/reporting; ciphertext
stays untouched and affected workspace operations are refused. A durable node
incident explains paired-key restoration or replacement. Fresh workspace-token
reissue cannot persist in this interim state; idea 01MAV1136B9PJ78QZBENK857EP tracks
quarantine/rekey/delivery design separately, referenced beside the write refusal.
Standalone runtimes never create the pinned key or persist renewed node tokens.
PR3304 isolation diff reviewed; preserve its child-env clearing/non-dumpable process
contract when rebasing whichever lands first. Production recovery remains unrun.

Parent expanded PR2 to the node-error reporter's independent status-only latch.
It now shares the SAM contract with node identity callbacks. Non-SAM refusals
retain queued reports beyond the ordinary attempt budget within existing queue,
spool and retention bounds, with capped backoff. Full errorreport package and
race/vet passed. Actual reporter-loop HTML/unrelated JSON403 cases were red on
old code, green on new. Status-only, never-terminal and overflow-ignored mutation
controls failed as intended. Oversized JSON-prefix responses are unrecognized.
Remaining workspace renewal, MCP exchange and message classifiers are tracked
once in idea 01MAV290QYJCQ3YH33ZMVBGMRQ, after focused duplicate searches.
Full hermetic Go suite at pre-expansion candidate passed5150, skipped34;
32packagespassed2skipped. Final errorreport expansion and no-row degraded boot
controls passed focused/race coverage; root full checks remain running.

Sonar cleanup: extracted deployment heartbeat payload and each response effect in
its existing order, heartbeat metrics, persistence/boot-reporter setup and runtime
context/cache wiring. Split scenario tables, fixture setup and synchronization;
group HTTP body metadata. No callback, deployment or constructor behavior changes.
Local cognitive complexity now <=15 for every newly added/touched function
(the unchanged detached-apply function remains18). Go reviewer verified effect
order and key pinning semantics; focused checks/vet pass. Root lint/typecheck pass;
root tests/build rerun passed after one unrelated migration test's5s timeout was
reproduced as a load-related transient (focused rerun passed). Final fullGo pending.

Raphaël authorized the local proxy stand-in proof on2026-12-27, verified in parent
chat message inbox-ask:01MATXWJPW3Q77F5YXHDWMFB8V. This waives only genuine edge
injection, not the normal fresh rented-node startup or real repair/restart proof.
No Cloudflare zone changes. Staging2 first queued turn07:24:41UTC; wake schedule
f1800ca6-6e03-4911-9664-05ab254b72da. No staging nodes created yet.

### Repair observability and live-proof scope

The existing node-management authenticated system-info response now exposes only
optional credential issued/expiry and persisted-issued timestamps. Missing fields
mean unknown, including older agents; public health does not expose them. A
synchronized bounded read of the host-private file allows an operator to prove
that repair persisted and that a supervised restart loaded that replacement.
Auth, absent-file/nonregular-file, real renewal-loop race and old-agent reader
controls pass; local Go and security reviewers approved the addition.

The supported live fixture will repair a healthy fresh rented server and prove
replacement issue-time continuity after restart plus a real workspace action.
Genuine rejected/paused-to-resumed and ordinary age-triggered renewal persistence
remain discriminating hermetic/local proofs. Direct D1 mutation was refused; no
supported short-lifetime staging override exists. Preserve callback generation
for this same-runtime repair. A supported credential-retirement action remains
missing and is noted in the investigation idea.
