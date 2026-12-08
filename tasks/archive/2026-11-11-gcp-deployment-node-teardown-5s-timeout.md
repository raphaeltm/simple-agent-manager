# Stopping a GCP deployment environment fails: node teardown has a 5 s budget

## Problem

Stopping a deployment environment whose node is a GCP VM fails on the first attempt:
`Stop failed during managed node teardown: The operation was aborted due to timeout`.
The environment goes to `error`, and `start` is then refused because it is "still linked
to a node". The node is left `destroying` with an hour of `cleanup_backoff_until`.

`cleanupDeploymentNode` (`apps/api/src/services/deployment-node-cleanup.ts`) runs
`deleteNodeResourcesStrict` under `AbortSignal.timeout(requestTimeoutMs)`. The env stop path
(`cleanupDeploymentNodeIfUnassigned` in `routes/deployment-environment-lifecycle.ts`)
and the scheduled sweep (`scheduled/deployment-node-cleanup.ts`) both pass
`stoppedHandoffRequestTimeoutMs`. Its default is `DEFAULT_NODE_STOPPED_HANDOFF_REQUEST_TIMEOUT_MS = 5_000`
(`packages/shared/src/constants/node-pooling.ts`). A strict GCP instance delete has to wait
for the provider's delete operation to finish before it has termination proof, and that
usually takes much longer than 5 s.

A retry made once GCP had finished the delete completed: a `DELETE` on the environment 90 s
later recorded `runtime_termination_confirmed_at` and deleted the DNS record. So the first stop
fails reliably and is recovered only by a manual retry, or by the sweep an hour later.

## Context

Found 2026-11-11 while verifying PR #2627 (D7) on staging. Environment
`01M75VC6AZRJR27DSBNW0KME2S` in project `01KWHD8XS7MQ7R6KWXJYRHDVH4`; node
`01M75VDHC45ECFD6YSFJCZ9ARC` (GCP, `europe-west1-b`, small). The release applied
(`observed=applied`, `seq=1`), then the stop failed 6 s after the claim. Decision row:
`destroy_failed` / `The operation was aborted due to timeout` / `deployment_teardown`.
PR #2627 does not touch teardown, strict deletion or providers.

## Acceptance Criteria

- [x] Stopping a GCP-placed deployment environment completes (or hands off to a sweep that
      completes) without leaving the env in `error`
- [x] The teardown budget is sized from the provider's real delete latency (rule 81: state the
      worst case), and stays resumable: a retry recognises an already-submitted delete
- [x] A test drives a provider whose delete takes longer than one request budget, and asserts
      the node is eventually confirmed deleted and the env can be started again
- [x] An env left in `error` by a failed teardown has a documented recovery path

## Implementation plan (2026-12-08)

Preflight: business-logic-change, cross-component-change, docs-sync-change.
Existing API/provider capability, no new external interface or dependency.
Trace: stop route claims stopping -> deployment-node-cleanup -> strict-node-deletion ->
node-provider-deletion -> GCP requestVMDeletion / getVMDeletionStatus -> persisted exact
incarnation proof -> retireDeletedDeploymentNodeRecord atomically unlinks environment.
The deployment adapter currently omits providerDeletion=request. Reuse the existing
write-ahead ticket and admin settings (15 s request, 30 min confirmation). Never treat
a receipt as proof. Pending keeps stopping/placement; genuine failure keeps error.
Relevant lessons: rules 47, 56, 62, 81. Existing tests use real SQLite D1 plus provider
boundary mocks; add a route/sweep/start regression with controlled provider operation.

- [x] Reuse two-phase strict deletion and preserve pending through the stop route
- [x] Resume pending receipts on the next sweep, bounded by the existing confirmation age
- [x] Test slow delete, interrupted submission, failed operation, expiry and restart
- [x] Document recovery, budgets, fleet throughput and dependency relationship
- [x] Local specialist reviews, full checks, ready PR / CodeRabbit
- [x] Staging2: apply release, stop, verify VM absent, clean up (max 1–2 VMs)
- [x] Archive this task in the PR after staging acceptance and final review
- [ ] Merge when gates pass, then observe production after deploy

PR relationships: #3037 moves stop orchestration into deployment-environment-stop.ts
and fixes pause/volume release; this adapter now uses its final location. #3038 fixes
missing GCP provider IDs and strengthens the same strict provider path; both merged
prerequisites are integrated below, with their capabilities reused without duplication.
SAM already supplied an isolated output branch; keep it. Main rejects direct task pushes.

## Historical local validation / review

These chronological investigation notes are superseded by the final release evidence below.

- Baseline root lint23/23, typecheck38/38; implementation build19/19 and API typecheck pass.
- Real GCP route/sweep/start regression suite38/38 passes. Surgical change back to
  providerDeletion=wait fails the slow-delete regression (409 vs200); restored.
- Includes lost accepted DELETE response, timeout before receipt, foreign/expired
  receipt, replaced runtime, genuine provider operation failure, confirmation expiry,
  paged deadline progress and two-sweep failed DNS on a proved-deleted linked row.
- Local cloudflare/security, test-engineer, completion/docs/constitution reviews pass
  for implementation. Fixed review findings: proved-deleted rows lacked failure
  backoff under pagination; added timeout-evidence and deadline controls.
- Initial Sonar S3776 addressed by extracting the paged sweep into a private helper.
- Staging2 documented OIDC sign-in verified; browser User-Agent avoids Cloudflare1010.
  Read-only inventory initially0nodes. No fixture VM or other resource created yet.
- Both prerequisites are merged and integrated (details below). PR3069 is ready;
  staging, full ready-PR CI and production observation remain release gates.

Final timeout discrimination: with only providerDeletion=request reverted to wait,
the real GCP adapter's PENDING operation outlasts the15s request and the stop returns
409 with the exact reported text, “The operation was aborted due to timeout.”
Restored code passes38/38(JSON success=true) and the final post-stop receipt assertion
passes the selected slow-GCP test. Root lint23/23, typecheck38/38, build19/19 pass.

Broad test follow-up: initial root run40/41tasks; API18918pass/9fail/8skip
across1218files. Seven failures were DNS tests mocking every admin setting to
undefined; delegate the two new deletion settings to the real resolver. The
finalizer scanner misclassified an unqualified status predicate; qualify it
without changing the query. A5s recovery test timeout passes without raising
its limit. All three failing suites55/55pass, JSONsuccess=true. Final root rerun passed41/41tasks, API18927passed/8skipped.


## Final prerequisite integration (2026-12-08)

- Integrated #3037 merge67bfa7a; pending stop handling now lives in its extracted
  `apps/api/src/routes/deployment-environment-stop.ts`. Its pause/volume tests stay intact.
- Integrated #3038 merge88062cde5; retained all GCP ownership and missing-ID recovery.
  Review found the deployment continuation still compared a recovered ID to its original
  null claim. The strict recovery writer now synchronously passes only its verified,
  persisted provider ID to this caller. Pending, timeout and failure fences use that ID;
  the original user and incarnation fences remain unchanged. Other strict callers omit
  the optional callback and keep existing behavior.
- Three real-GCP/SQLite regressions failed before the fix: a pending sweep retained its
  one-hour backoff, an accepted response timeout returned failure, and a genuine refusal
  did not reach the environment error write. Four cases now cover those paths plus a
  foreign installation that is never adopted or deleted. Combined six suites173/173PASS,
  JSONsuccess=true; API typecheck and targeted lint pass. Cloudflare/security and test
  reviewers re-reviewed this composition and PASS.
- Rebuilt workspace packages after the merge (root build19/19PASS); stale local dist
  initially omitted #3038's schema columns/provider methods. No schema/test guard relaxed.
- Staging fixture remains uncreated. Released own turn (workflow48088095985SUCCESS) for
  the queued Mermaid task while validating the integration; re-reservation48089101214
  confirmed; current staging2 queue places this task at16:49UTC. Real GCP
  release/apply/stop/absence/cleanup and production observation remain.
- Final root lint23/23, sequential typecheck38/38 and build19/19PASS. Running build
  and typecheck concurrently initially raced the installer generated scene output;
  the sequential typecheck passed with no source changes. Full test run is pending.
- Ready-PR Codex review identified a missing stopped lifecycle event on asynchronous
  finalization; retirement now captures affected environment identities with atomic
  UPDATE RETURNING and invokes the canonical best-effort stopped recorder. The route
  avoids duplicate publication. The async regression failed before the fix (zero event
  calls); lifecycle49/49 and related caller59/59 tests, API typecheck and lint PASS.
  Retries, shared-node stops, synchronous stops and failed retirement are covered.
  CodeRabbit skipped review with “Bot user detected” after the15:05UTC request.

## Final review follow-up

- Strict teardown helpers reduce the touched orchestration function complexity while
  preserving recovery callback timing, identity fences, ProviderRequestContext and
  proof ordering. Seven focused suites189/189PASS; API typecheck/lint and final
  Cloudflare/security delta review PASS. Remote Sonar confirmation is pending.
- Three sequential-await findings are intentionally annotated: durable eligibility
  writes must precede destructive I/O, and each completed attempt changes the shared
  remaining deadline before the next candidate starts. Provider cleanup stays serial.
- Final broad run40/41tasks: API19006passed/8skipped, one unrelated request-context
  integration failed on a non-JSON `missing attempt` response. Isolated rerun passed
  with no source/test changes; full ready-PR CI remains required.

- Codex follow-up4843214144 found an indirect duplicate stopped emitter in the
  provider-existence release success loop. Removed it; canonical retirement owns
  every proved node unlink, and only shared/unplaced stops publish from the route.
  Audited all environment recorder sites, cleanup callers and indirect retirement
  callers. Real sweep→provider probe→cleanup→strict deletion→retirement regression
  was red with two events; existence+vertical suites87/87PASS, API typecheck/lint and
  security/Cloudflare delta review PASS. Controls cover no event on first absence,
  live sibling untouched, repeated sweep, and one event per environment on a shared node.
- The strict helper's final Sonar S107 finding is addressed by grouping its callbacks
  into one typed argument (seven parameters);189/189 focused tests/typecheck/lint PASS.
- Coordinator temporarily holds merges until the queued main production tip actually
  deploys; keep other gates progressing. No staging resources created yet.


## Final release evidence (2026-12-08)

- Source head `4aed9f28f61bbeff4ccb27ceae25a47f85a51a66`: full ready CI
  `48095592682`, smoke `48095592607`, all local specialists and Sonar PASS.
  Final root tests41/41tasks, API19008passed/8skipped, lint23/23,
  typecheck38/38 and build19/19 PASS. CodeRabbit skipped; both Codex findings resolved.
- Staging2 deploy `48132562205` SUCCESS on the exact source head, including commit
  verification and runner Health Check. No Cloudflare403 exception applies.
- Created one fixture in existing project `01M7M62YQ2XRZ6HYT1VYJ3WDS2`:
  environment `01M9BG82D9QZQ7RNFH5TKE8HYE`, release
  `01M9BG8ABE5XG8WC1D3AN9TAG1`, node `01M9BG8BDM996CHXG05H0TBR2F`.
  Small GCP `e2-medium` in `us-central1-a`; no resourceRequirements supplied.
  Actual release reached applied19:01:50Z; heartbeat19:01:45Z. Apply events confirmed
  health checks and Caddy reload succeeded.
- Playwright clicked Pause, then the real confirmation button. The actual Stop POST
  returned200 in9426ms, beyond the old5s budget, with no error/warnings. Environment
  stayed stopping and linked while GCP deletion remained pending. No manual retry.
- Read-only GCP GET for exact `sam-staging-infra/us-central1-a/`
  `node-01m9bg8bdm996chxg05h0tbr2f` established instance164757559863274985 and
  matching node/installation/incarnation ownership labels: RUNNING before Pause,
  STOPPING19:02:27Z, structured404/code404 at19:03:56Z.
- Read-only staging2 D1 confirmed nodes.status=deleted and
  runtime_termination_confirmed_at=2026-12-08T19:05:44.244Z. API observation19:05:45Z
  confirmed environment stopped/nodeId=null, without error. Playwright showed Paused
  and an enabled Start button. The automated real-GCP/SQLite test exercises actual
  Start success; a second live VM was unnecessary.
- Dashboard, Projects and Settings browser smoke passed with zero page errors.
  No UI or infrastructure paths changed; their visual-change matrices are N/A.
- Fixture DELETE200/no warnings; node and environment lists empty. Only our fixture
  was removed; existing project retained. Exact GCP absence independently confirmed.
- Final task-completion review PASS for implementation, tests, docs and live gates;
  archive gate PASS. Lease release48138645026 SUCCESS; live queue19:10:46Z showed
  holder=null and next task in its protected turn; next task notified.
- Production deployment and15-minute/three-cron read-only observation remain pending
  until merge. Count real teardown attempts and disclose a zero-attempt observation gap.
