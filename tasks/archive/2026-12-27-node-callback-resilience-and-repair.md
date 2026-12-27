# Node callback resilience and Operations repair

## Result

PR #3303 merged as `5f9a09424e365e18e3270d927ba23f97fc015646`; its exact main CI passed. PR #3305 implements repair and has completed the accepted live proof. Its final evidence, ready checks and merge are still release gates; the overall task remains open until those pass and main CI is green.

## Engineering checklist

- [x] Recognize genuine SAM rejection by the existing status-specific JSON error contract over HTTPS, rather than status alone; sanitize callback diagnostics.
- [x] Keep genuine revocation fail-closed and retry intermediary failures with bounded backoff. The default heartbeat retry ceiling preserves the normal one-minute liveness probe cadence.
- [x] Prove challenge-page 403 versus genuine SAM rejection through the real heartbeat loop, with discriminating mutation controls.
- [x] Deliver fresh callback identity in the body of the existing independently authenticated node-management channel, with issuer/audience/type/scope/node/lifetime and generation checks.
- [x] Preserve callback generation for this same-runtime repair. Recheck managed running VM ownership, provider instance, runtime incarnation and generation before signing and delivery; retain Operations approval, audit and single-use execution.
- [x] Atomically persist validated repair and ordinary heartbeat renewal before adoption; fence stale in-flight callbacks and resume node/reporting loops without workload restart.
- [x] Preserve the legacy boot-derived workspace encryption key in a private host file, with a SQLite fingerprint. Missing/mismatched paired keys preserve ciphertext and management/reporting while refusing unsafe workspace operations. Standalone runtimes do not write node-private credentials or keys.
- [x] Add Operations repair beside restart, authenticated timestamp-only system-info metadata, shared contracts and documentation.
- [x] Complete Go, security, UI and completion reviews, meaningful cross-boundary/loop/race tests, final implementation CI and manual CodeRabbit requests. CodeRabbit returned quota/skipped outcomes; no outstanding findings.
- [x] Record a normal-binary local HTML403 stand-in with real staging heartbeat continuity and fresh rented-node startup. The owner accepted this stand-in instead of a real Cloudflare injection.
- [x] On a fresh managed staging VM, execute real approved repair, prove same-process persisted issue-time advance, restart only the agent, prove new-process reload continuity and a later accepted control-plane heartbeat, then complete get_instructions and a successful command in a distinct new chat on that same VM.
- [x] Document future legacy-server recovery and supported edge exemptions in the existing idea; perform no production recovery or Cloudflare setting change.
- [x] Delete all disposable staging tasks, both workspaces, node and profile; restore offering and Operations settings; read back cleanup and release the lease.

## Proof and limitations

The final live candidate is `5ea7c140f07aea3d5a4e0ea3909c69d679206990`, whose entire Git tree equals reviewed `77aff522b781810e35ddbdf95dac40470411e376`. Agent release is `aec3a4fbbde0850520ffdd3ee0c5226241b7bb87`; this agent change rotates the fleet required version (rule54). Existing binaries do not upgrade automatically.

Final staging2 deployment completed at10:26:12UTC. Smoke:12 passed,1 opt-in skipped. The fresh VM reported at10:33:18. Repair advanced issue time from1798367481 to1798367838 in the same process and persisted it. A new process after agent-only restart loaded that same repaired issue time. At10:41:32, the control plane had accepted a heartbeat later than the new-process metadata check. At10:43:27, a distinct new chat on the same VM had completed get_instructions and exec_with_secrets: exit0, the expected new workspace and an absolute pwd output were in one result. No token values or user content were printed in evidence.

Genuine SAM rejection → pause → authenticated repair → resumed reporting is a discriminating real-loop hermetic/local proof, not a live revocation claim. Ordinary age-triggered renewal persistence/restart is also hermetic: there is no supported short-lifetime staging override. Repair does not retire the previous credential; supported operator-only credential retirement remains a follow-up.

Existing linked-chat follow-ups did not resume after an earlier agent restart. Source review traces a pre-existing managed-startup/session-host restoration gap, tracked in idea `01MAVCYRK423VQQ86MX9G85EB4`. Startup/restoration decisions are unchanged by this PR; reporter binding preserves restoration identity. The dispatching agent accepted the narrower new-chat-on-the-same-server live proof for this independent gap. No credential-decryption failure was established. The runbook warns operators about live chats.

Final implementation CI `52090507799` passed every implementation check; only the missing annotated MP4 and dependent aggregate failed. The evidence check must pass on the final ready candidate before merge. Main CI must then pass on its exact merge commit. Specialist results and all review outcomes are maintained in the PR body. Sonar has only the reviewed Reporter-owned context-lifetime warning; no suppression was added.

## Operator recovery and edge

Original investigation: idea `01M8NWFD5J5RMWNJT79PR42N93`. The August deployment server was not restarted, upgraded, redeployed or deleted. Its application containers, volumes and data were not touched. Restart alone reloads the possibly expired provisioning credential; the old binary has neither management restart nor repair route.

The future operator procedure requires trusted pinned artifact/digest verification, authorized SSH/provider-console access, current ownership/role/path and zero-live-chat checks, no queued release/routing/retirement/deletion intent, preserved deployment configuration/state/data, original callback file retained until the new agent pins its legacy key, agent-service-only upgrade, then approved Operations repair and advancing heartbeat/app-baseline verification. An authorized read-only generation check must show NULL for the legacy no-cgen credential; otherwise stop for a tailored plan. Final approved merge/artifact identity must be recorded before an operator acts. No steps have been executed.

Production zone is Free Website. Bot-management setting/event reads were denied. One harmless Go-client heartbeat probe reached SAM JSON401 without a challenge, which does not establish that all VM addresses are exempt. Free Bot Fight Mode cannot use WAF Skip/Page Rule exemptions. Raphaël must inspect/select disabling it or a supported paid Super Bot Fight Mode/scoped Skip design; fixed-IP Allow rules have broader effects. No zone settings were changed.

Cleanup readbacks passed at10:45:39UTC, both authenticated controllers closed, and staging2 was released at10:46:29UTC. Final task-completion review passed at the live candidate with no critical/high findings.

## Release gates still to finish

Prepare and verify the downloaded annotated Library MP4, attach exact generated evidence and current specialist results, wait for final ready CI/review findings, merge PR #3305 with head matching, monitor its exact main CI, consolidate the operator runbook with approved artifact identity, and report the dispatching agent. Do not describe the change as deployed to production. No inbox item is requested.

## References

Rules27,34,54 item13,62,72,74; PRs #3303/#3305; original idea `01M8NWFD5J5RMWNJT79PR42N93`.
