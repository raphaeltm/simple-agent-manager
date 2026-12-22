# Scaleway VM-path errors never reach `classifyScalewayError`

## Problem

`classifyScalewayError` (`packages/providers/src/scaleway.ts`) is called only from
`ScalewayProvider.mapProviderError`, and that mapper is wired only into `ScalewayVolumeClient`
(`scaleway.ts:168`, `scaleway-volumes.ts:104`). `createVM`, `deleteVM`, `listVMs` and the power
operations never call it. Every Scaleway VM error therefore reaches the TaskRunner as
`category: 'unknown'`, so a Scaleway out-of-stock error fails the task on its first offering
instead of descending the pool's fallback chain. GCP had the same bug, fixed in
`tasks/active/2026-11-07-gcp-create-error-classification.md`.

The classifier also maps a bare HTTP 503 to `transient_capacity` (`scaleway.ts:88`). On a create
POST, a 503 does not prove that no server was created. `transient_capacity` makes the TaskRunner
delete the node row and create on another offering, which can leave a ghost VM and bill twice
(TLA+ path P2, idea `01M6NXTF2RQ5QXHM7YZ4ZF0XBK`).

## Context

Found by the architecture reviewer during PR 1 of the provider-priority work (2026-11-07), and
confirmed by grep.

## Acceptance criteria

- [x] Scaleway VM create errors carry a category assigned at construction (rule 72).
- [x] A bare 503 on create is not `transient_capacity` unless Scaleway's body proves an
      out-of-stock condition.
- [x] Provider tests drive the real `ScalewayProvider.createVM` with fresh responses per call and
      assert the parsed message and code.
- [x] An action-layer test shows a Scaleway out-of-stock error descending the fallback chain, plus
      a control showing an auth failure fails fast.

## Research and implementation plan

- [x] Trace real HTTP producer and all category consumers; follow archived GCP fix.
- [x] Split Scaleway metadata, image lookup and existing cleanup helper before adding behavior (721 lines).
- [x] Classify every VM HTTP failure through one boundary mapper, preserving message, code, cause and context.
- [x] Require explicit stockout evidence; generic transient/503 stays unknown.
- [x] After allocation, prevent capacity/quota fallback even when terminate acknowledges cleanup; no new destructive discovery.
- [x] Real-provider tests mint fresh responses and pin message/code, conflicting signals, auth/quota/rate/config controls and caller cancellation.
- [x] Action-layer tests drive real Scaleway create errors through fallback and fail-fast controls.
- [x] Surgical revert validates wiring (17 provider / 2 action failures), unsafe 503 (4 / 2), and post-create quota (2 / 1). All restored.
- [x] Provider suite, action suite, lint/typecheck/build and local specialist review.
- [x] Staging status both installs; deploy freer one, inspect enabled credential metadata only, smoke; bounded create/delete only if configured and cost estimated.
- [x] Archive task and document next-release verification. Merge and main-CI monitoring are tracked in the PR and local workflow state; never run Deploy Production.

## Consumer inventory (rules 67/72)

| Consumer                                                              | Effect                                                                                              |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| TaskRunner handleProvisioningAttemptFailure                           | Explicit stockout descends; unknown/auth fail fast without second create.                           |
| node-provisioning-failure finalizeNodeProvisioningFailure             | Explicit pre-allocation capacity allows descent-loop row deletion; ambiguous 503 retains error row. |
| node-provisioning-predicates isProviderCreateRejectedBeforeVmIdentity | Hetzner only, unchanged; durable Scaleway outcomes retain exact reconciliation.                     |
| hetzner-server-create retry loop                                      | Hetzner only, unchanged.                                                                            |
| node-manual-deletion / node-teardown-credential-rejection             | Scaleway HTTP auth errors now recognized as credential rejection; no ownership changes.             |
| deployment-node-provider-existence-probe                              | Lookup auth/rate errors retain appropriate refusal behavior; no ownership changes.                  |
| ScalewayVolumeClient mapper                                           | Same mapper; bare/generic transient 503 is now conservative unknown, no new retry behavior.         |
| deployment-provisioning                                               | Existing provisionNode error and rollback flow; no capacity fallback on ambiguous creates.          |

## Preflight and risk

Classes: external-api-change, business-logic-change, cross-component-change.
Data flow: ScalewayProvider.createVM -> scalewayFetch/providerFetch -> ProviderError ->
provisionNode -> handleProvisioningAttemptFailure. Durable provisionNode wraps non-Hetzner
uncertain outcomes in NodeAllocationUncertainError before exposing a capacity category.
No destructive ownership rules are widened. Known-server cleanup remains existing behavior.
Billable resource: provider server; the invariant is no second allocation after uncertain POST.
Official reference: https://www.scaleway.com/en/developers/api (5xx means server error, not proof
of non-allocation), plus Instance API and official stockout troubleshooting. Search cost $0.
Public compute-pool guide already documents unclear 503 refusal; add Scaleway stockout wording.
Constitution: correctness/reliability, no new settings/dependencies or speculative infrastructure.

## Post-mortem

What broke: Scaleway stockouts stopped on the first permitted offering; classifying bare 503
as capacity could abandon a possibly created billed server.
Root cause: VM calls went straight to providerFetch without the volume-only mapper, and the
classifier equated provider transient vocabulary with safe recovery. See rule 72 and the GCP
predecessor. Existing tests covered success/cleanup but not real producer -> fallback composition.
Process fix: regression tests exercise the real producer and action, including ambiguous controls;
existing rules 72, 62 and 56 already prescribe this and need no duplicate standing guidance.

## Review and staging evidence

All three local reviewers identified the post-allocation quota replacement hazard. Fixed by
normalizing both capacity and quota to unknown after allocation; a pre-allocation quota positive
control and a post-allocation quota control exercise ranked-provider fallback. Test fixture
cleanup errors have a distinct code/message so original-error preservation is observable.
Provider suite: 988/988; action suite: 42/42; website suite: 66/66. Root lint and typecheck pass;
root build passes. Full root test rerun follows the website fixture source-path adjustment.
Staging status at 07:43 UTC: staging free, staging2 held until 09:01. D1 read-only metadata at
07:52 UTC: enabled Scaleway platform credentials=0, active legacy credentials=0, active joined
composable cloud configurations=0. No credentials added. No live Scaleway VM run; estimated
incremental Scaleway VM cost €0. Provider/action tests plus ordinary staging smoke are required.

After the next owner-approved production release: check deployed version includes PR3194, basic
health/version smoke, and inspect normal Scaleway placement diagnostics for explicit stockout
fallback versus ambiguous-create refusal. Full lifecycle tests belong on staging. No production
provisioning or Deploy Production command is authorized or needed.

Final full validation: root lint/typecheck/build passed. Root test completed 40/41 tasks; API
19313 passed, 8 skipped, 1 unrelated 5000ms deployment-error-recovery timeout. Complete isolated
rerun of that file: 34/34 passed. Web5658, provider988, website66 all passed. No source change
for the load-sensitive timeout; PR CI must still pass before merge.
Staging choice changed at07:58: both occupied, staging2 earlier turn. Reserved staging2; its
holder released early07:59:48. Staging2 credential metadata also platform0/legacy0/composable0.
Same installation-service deployment job35d747122e5f2824a40ecb1cf021eef9 is publishing runtime
head087d4558c1732be82a639a3a4c494bab0a63d620. Later validation-only task-file commits do not
change that runtime. Follow the PR body for final staging, CI, review and merge evidence.

Staging result: installation-service job35d747122e5f2824a40ecb1cf021eef9 completed08:12:34Z
with runtime commit087d4558c1732be82a639a3a4c494bab0a63d620. Normal Playwright smoke:12 passed,
1 opt-in performance audit skipped. Dashboard/projects/settings/navigation/auth/health/CORS pass;
owned smoke sessions revoked. Initial runner output-dir EACCES recovered by writing under .tmp/.
No test VM or credentials added; releasing staging2 for next queued task.
Independent GitHub Codex review11995c0: no findings. CodeRabbit requested at ready08:14; its
trusted workflow startup_failure and bot Review skipped end the best-effort wait per rule25.
