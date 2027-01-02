# Disposable GCP provider reboot verification

## Scope and preflight

Task 01MBBGTSFZJ92EC5H468VBG438, output branch `sam/build-reusable-provider-level-vbg438`, base main `9351653ce`. Use the SAM-owned checkout; keep task on the output branch under the explicit own-branch instruction. No production deploy/infrastructure/default changes, SAM dispatches, owner-added machines, shared nodes or other agents' resources. Preserve the existing `.codex/config.toml` edit.

Classes: external-api-change, cross-component-change, business-logic-change, security-sensitive-change, docs-sync-change. No UI. Parent owns combined rootless recovery validation and rollout. Reference only: [default-on preconditions](../backlog/2026-12-29-rootless-docker-default-on-preconditions.md); do not edit it.

## Research and design

Existing node provisioning/stop/delete and diagnostics are in `apps/api/src/routes/nodes.ts` and `nodes/diagnostics.ts`. Existing exact credential path: `resolvePinnedNodeProvider`; exact installation/environment/incarnation labels: `expectedNodeOwnershipLabels`. GCP `runInstanceAction` only starts/stops, resolves mutable names and waits. Reboot will be an optional two-phase provider capability, unsupported providers refuse explicitly, with no automatic retry/fallback. GCP addresses numeric ID only, verifies project, zone, ID and labels on its final read, and binds operation targetId/type. Numeric reset support must be verified live; refusal never falls back to a name.

Official docs inspected 2027-01-02: [reset REST](https://docs.cloud.google.com/compute/docs/reference/rest/v1/instances/reset), [reset guidance](https://docs.cloud.google.com/compute/docs/instances/reset-instance), [operation status](https://docs.cloud.google.com/compute/docs/reference/rest/v1/zoneOperations/get). Hard reset can lose unsaved memory/corrupt disks. Existing provisioning credential needs `compute.instances.get`, `compute.instances.reset`, `compute.zoneOperations.get`; no role/binding changes. The separate debugging viewer is unsuitable. No OAuth/WIF issuer/audience changes or registration steps.

Threat boundary: same installation and environment may share a GCP account with foreign installations. Exact labels and pinned credential generation bind the VM, not names/prefixes/account membership. Only an authenticated superadmin who owns the node can explicitly authorize a disposable reset; the workspace must be the one exact exclusive workspace, owned by that caller. No cross-user/project credential fallback. No secret values leave the Worker. A compromised ordinary session gets no new capability; a superadmin owner can affect only its explicitly confirmed disposable staging node through this path. Production rejects unconditionally.

The caller lives under the existing node surface, with a durable one-shot D1 claim. A unique node claim (retained until node deletion) fences new placement using the existing provisioned-node hold predicate. Its current callers are workspace-admission-sql (final atomic reservation), reusable-node-authority (selection), and their tests. Existing holds retain semantics. Unknown send outcome remains unknown forever: inspect, never resend. A fresh diagnostic host uptime must show a boot after dispatch and before a current post-dispatch heartbeat; acceptance and operation completion alone are not recovery. Node/workspace Docker/chat persistence checks belong to the parent checklist.

## Correctness

Level 3: concurrent starts, admission versus claim, interruption between claim/send/persist, late provider completion and heartbeat/timeouts. Model before implementation. One disposable incarnation, two callers, two provider identities, fresh/stale boot and heartbeat evidence, bounded clock. Claim and admission each map to one D1 atomic statement. Provider POST uses immutable numeric ID. No liveness claim if caller crashes; no automatic recovery sender. Timeout is inconclusive, never success.

## Checklist and acceptance

- [x] Run bounded TLC, positive and broken-transition controls; preserve exact model/config/results.
- [x] Add optional provider reboot request/status capability; test exact identity/scope, missing ownership, cancellation, pending, failed and malformed operations; no retry or name fallback.
- [x] Add staging-only one-shot node caller and indexed admission fence; test actual HTTP entry point and real SQL races/refusals, including production, owner-added/shared/foreign/ambiguous targets.
- [x] Document exact CLI invocation and interpretation; caller tests cover pending/failure/unknown/timeouts and fresh boot plus current heartbeat.
- [x] Local lint/typecheck/test/build and specialist/task-completion reviews; all implementation findings addressed. Ready PR/CI/CodeRabbit gates remain below.
- [ ] Own-lease staging deployment, bounded disposable GCP reset and recovery evidence (under $1 compute), restore settings and delete only own resources; concrete evidenced blocker is allowed by request if safe alternatives fail.
- [ ] Return exact PR, invocation, evidence and limitations through coordination channel; merge only with all gates passing. Parent owns combined managed staging test and rollout.

## Verification log

No cloud resources created or mutations performed. Provider tests: 20 red before implementation, then green. HTTP caller and existing placement/history tests: 151 passed before added boundary cases. CLI six tests passed. Exact CLI→HTTP→SQL→GCP-adapter slice passed with only network/auth/host diagnostic boundaries faked.

Model: `docs/architecture/DisposableReboot.{tla,cfg}`. Final expanded model includes an unrelated boot before the provider operation begins: 942 generated, 294 distinct, zero queue, depth 11; all invariants and BoundedExit pass. Earlier model's removed admission fence trips NoSharing; NeverRecovered positive control reaches recovery. Rerun controls on final revision before completion. Java 17.0.21.1 via pinned eclipse-temurin digest `7b3f930567d8ba7b2abb76dda6a57a4ee8d626e561358e59913dd10a86284acf`; official v1.8.0 GitHub asset digest `31fe0a81bb10c68f42b1a3fbfb9b3134122e866bfe6191869291b4d41a55191c` verified against release API (repo reference's old digest differs). Actual TLC 2026.12.31.144741 rev7695719. Bounded pass verifies selected abstract actions only, not implementation.

Specialist review found expiry-during-provider-read, deadline-after-await, and expected reboot-downtime polling gaps. All fixed, with independent security/Cloudflare re-reviews passing. Fresh boot binds to the exact provider operation's validated startTime, not claim time.

PR https://github.com/raphaeltm/simple-agent-manager/pull/3431. All specialist findings now addressed; independent security and Cloudflare re-reviews PASS. Doc-sync findings (API reference and precise operation/claim wording) corrected. Provider26/API36/Workers22/CLI8 focused tests passed. Full lint22tasks/typecheck36tasks/build18tasks passed. Full tests first hit unrelated installer timing under simultaneous checks; serialized rerun pending (installer853passed/1skipped, project-data595passed). Model final controls re-run successfully: broken NoSharing trace and positive recovery trace.

Read-only staging2 prerequisites: existing own user GCP WIF credential, sam-staging-infra/europe-west1-b, superadmin workload sign-in works, no live nodes, rootless switch false. Catalog API/Cloud Billing pricing2vCPU8GB e2-standard-2+50GB USD0.080564775/hour; one disposable <=1h conservative <$0.20 vs <$1 budget. No lease/resources/compute yet. Parent/sibling notified; sibling uses primary staging, this task plans staging2.

Final local validation: serialized root tests EXIT0,39/39tasks (31cached),16m13. API1,318passing/4skippedfiles,21,347passing/8skippedtests; web6,288,installer853/1skip. Full lint22/typecheck36/build18 tasks passed. Test-only final additions independently cover fresh-boot with missing/pre-boot/future/stale heartbeat, actual HTTP shared workspace refusal/deleted positive, and authority changes during awaited host evidence. Task-completion review findings ADDRESSED. Context-budget --check passed after reference edit.

Surgical implementation controls:28 guard removals produced assertion failures, each restored in finally. Environment -> production/custom HTTP refusal; admin -> ordinary-user refusal; four plan bindings -> exact authorization refusal; ten atomic SQL authority/exclusivity predicates -> corresponding mid-await or foreign-workspace refusal; shared-node NOT EXISTS -> five second-workspace cases; fresh boot/operation start -> unrelated boot case; heartbeat -> five independent heartbeat cases; after-await deadline -> late evidence; provider final ID/zone/RUNNING -> final identity cases; operation target/type/name -> malformed completion; ownership equality -> all six exact label cases. No import/build failures counted. Scratch results stay uncommitted; restored provider/API/CLI suites rerun before ready.

Automated Codex review5123294650 identified a false negative for delayed inspection: post-reset uptime can exceed the pre-reset sample within the recovery deadline. Regression (120s before,170s postboot,240s elapsed) failed before the fix. Removed only the uptime-decrease conjunct; exact provider startTime/host boot lower bound, current postboot heartbeat, identity and deadline remain mandatory. Preflight uptime remains recorded evidence. The abstract model already keys recovery on boot-after-operation and does not model an uptime-decrease condition, so no modeled transition changes. Independent security re-review and API60 rerun required before the live trial.

CI selection check caught two transitive API-unit inputs missing from the workflow filter: the shipped caller and its staging registry. Added those exact paths only; read-only review PASS. Existing scanner failed on those inputs before the correction; the local rerun passes API-unit, but its packages scan sees generated ignored Mermaid chunks from the earlier full build. Moved only those own generated chunks aside and reran the86-case selector suite. No runtime, job permission or deployment setting change.
