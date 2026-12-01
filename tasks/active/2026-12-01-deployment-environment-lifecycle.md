# Deployment environment lifecycle fixes

## Problem

Pause fails after a failed first apply when the node agent has no in-memory engine. Node deletion leaves environment volumes attached to the deleted provider server in D1.

## Research and preflight

- Classes: cross-component-change, business-logic-change, infra-change, docs-sync-change.
- Verified both defects on origin/main `6f6b51eb2aa9aa543ab47dc3bf53ab69f49014d3` before editing code: `deployment_lifecycle.go` returns 404 for a missing engine; `node-resource-deletion.ts` drops `StrictNodeDeletionResult.providerInstanceId` before `nodes/delete.ts` passes it to `retireDeletedDeploymentNodeRecord`, whose SQL predicate requires it.
- Pause trace: lifecycle route → teardownLinkedDeploymentNode → node-agent POST teardown → Go handler/Engine.Teardown → provider detach → strict VM deletion → retirement D1 batch. Delete trace: real DELETE node route → deleteNodeResources → strict provider termination → retirement batch → volume row release.
- Multiplication: lifecycle-only operations, no additional hot-request queries. Docker project inventory must inspect the environment's compose label, including stopped containers that could restart; no inference from engine absence or legacy 404.
- Existing compatibility: keep existing successful teardown response; old agent 404 remains fatal before detach. Fresh VM agent binary required for staging (rules 27/54). No new env vars, schema migrations, dependencies, auth models, or infrastructure.
- Relevant incident guidance: rules 28 (real SQL predicates), 44 (lifecycle finalizer writer contracts), 54 (rollout), 71 (legacy lifecycle capability), and 62 (real triggers). Existing strict deletion already returns provider identity; preserve it rather than re-reading mutable node state.
- API reference loaded for node Delete. Public deployment lifecycle guide will describe safe pause behavior and preserved volumes.

## Implementation

- [x] Go regressions through authenticated teardown route: empty project, project surviving agent restart, Docker inspection failure; protect existing teardown.
- [x] Agent returns teardown success only with real absence evidence when engine is absent; inspect before unmount/detach for partial applies too.
- [x] API stop route tests: safe empty-project answer, still-running refusal, legacy-agent 404 refusal.
- [x] Real DELETE /api/nodes/:id with real SQLite and real deletion adapter releases only volume attached to deleted server; different-server and different-environment controls survive.
- [x] Propagate provider server identity from strict deletion result.
- [x] Relevant lint/typecheck/test/build and regression discrimination.
- [x] Local specialists and implementation completion review; addressed mount recovery, late-fetch race, and Caddy retry findings. Release completion remains pending.
- [ ] Staging deploy green (or coordinator-relayed explicit waiver); reproduce failed apply → Pause and node Delete → Start, at most one VM; clean all resources and verify absence.
- [x] PR note on idea 01M822HR6XW0QG3QX5SSYR05V8; complete idea only after production deploy.
- [ ] Merge gates/CodeRabbit; production deploy and read-only version ancestry check plus D1 orphan attachment query; report to coordinator.

## Acceptance and release constraints

All user acceptance criteria apply. No production data repair. Existing staging-health waiver ask is 01M8R81V4Q5376Y1TCTW1AQMZ6; do not duplicate. PR URL, deployment outcome, and production query result required in final report.

## Review and validation evidence

Go server/deploy race suites pass. Targeted API: 128 tests pass in 5 files. Final root lint (23 tasks), typecheck (38), test (41) and build (19) pass. API: 1214 files passed/4 skipped, 18901 tests passed/8 skipped; web: 439 files/5602 tests pass. Regressions verified discriminating: missing-engine route returned 404 before change; real DELETE left the matching volume attached; bypass fetch locks makes both fetch barrier cases fail; remove callback lifecycle guards makes all four stopping/stopped refusal cases fail. Reviewers initially found mounted-filesystem recovery and late heartbeat apply gaps; both fixed and re-reviewed PASS. Caddy reload failure retry also fixed with regression coverage.

The agent now recovers the canonical disk-backed engine before teardown. Its mutex covers payload fetching and apply, so teardown cannot be overtaken by a fetched payload. Stopping/stopped environments refuse new release and route-config payloads at the API boundary, including for old agents; interpolation-env reads remain available for cleanup. Persisted mount roots from failed-initial releases are retried. Caddy cleanup retries after partial failure. Engine lifecycle, fetching and Caddy methods were extracted to keep source files under the size budget.

PR: https://github.com/raphaeltm/simple-agent-manager/pull/3037. Task-only direct main push was rejected by GH013; tracking ships through this PR. Existing SAM-isolated output workspace reused.

Ready for review 2026-12-01 10:12 UTC. CodeRabbit label request fired trusted workflow 46624320967, but configured PAT returned HTTP401; bot reports Review skipped/Bot user. No duplicate trigger or waiver requested. Sonar duplication finding in extracted engine fetch methods addressed with one shared authenticated HTTP helper; focused fetch/routes/teardown race tests pass. Staging2 slot reserved for10:53:44 UTC. No test resources created.

## GitHub review follow-up

All four Codex findings were implemented and independently re-reviewed PASS:

- Old-agent payload delivery race: attached-volume Pause uses strict managed VM deletion and confirms absence through the exact provider credential before retiring volume attachments when the reported agent does not match the deployed required version. Provider-pending/unknown results preserve attachments for retry; active siblings refuse deletion. Existing deleted-node proof is revalidated. The atomic cleanup claim carries attached-server evidence into scheduled retry owners. Current agents retain live teardown and detach.
- Compose wrappers: Docker inventory uses its own Docker CLI executable, independent of `docker-compose` or `sudo docker compose`.
- Partial release writes: remove only a freshly owned incomplete directory before the mount phase; existing or corrupted release inventory remains fail-closed.
- Restart recovery timeout: recover the canonical engine without discovery reconciliation before request-bounded teardown.

Real SQL delayed-delete, unknown version, deleted proof, active-sibling and scheduled-retry controls pass. Removing only provider absence makes three tests fail; removing only attachment inheritance makes two scheduled retry cases fail. Go partial-write, wrapper and bounded-recovery tests were also proved discriminating. Full Go server/deploy race rerun passes (140.379s/3.142s). Final API targeted rerun: 219 tests in eight files pass, including deletion and cleanup controls. Final lint/typecheck/build rerun is in progress. Lifecycle source was split into the existing stop module to keep both source files below 500 lines. Sonar duplication from the earlier method extraction was removed with shared HTTP fetching; latest analyzed head passed the quality gate.

Two further Go review findings were addressed and independently reviewed PASS: a failed initial apply that started containers now uses a saved release with matching sequence/environment/node/status for graceful Compose teardown before absence verification; unknown state remains refused. Busy teardown returns typed HTTP409 immediately instead of waiting past its request deadline. Signed Apply -> failure -> restart -> refusal -> successful retry coverage and binding controls pass; surgical cleanup and lock reversions make the incident tests fail. A final full Go race rerun is in progress before release.

The seventh Codex finding was addressed and independently reviewed PASS: legacy/unknown-agent Pause now requires strict VM absence for volume-free environments as well. Shared nodes refuse Pause with the environment still linked; current-agent shared Pause remains supported. The atomic cleanup claim carries the exact linked stopping environment and agent version into scheduled retries. New real SQL cases cover legacy/missing version, missing required-version configuration, owner success, shared refusal, current-agent control and foreign-node scope. Restoring the attached-volume-only condition fails exactly six cases; removing retry inheritance fails three owner retry cases; removing the node scope fails the foreign-node control. Final targeted API rerun: 226 tests across eight files pass.

Sonar's test-fixture duplication was removed (gate now passes at 1.7%); inherited Apply complexity exposed by the private locked-method extraction was reduced through an order-preserving registry/mount preparation helper. Final Go and completion reviews PASS; focused race, registry ordering, redaction and partial-apply lifecycle tests pass. No test resources created yet. Earlier staging candidate46627454600 failed only Health Check, as expected from the known bot block; updated runtime candidate deployment and live verification remain pending.

The eighth review finding was fixed within the new absence-proof path: explicit environment teardown runs `down --remove-orphans`, so an interrupted update cannot wedge Pause with a newly named service absent from the previous release Compose file. Generic apply/revert Compose-down behavior is unchanged. The new signed Apply regression starts the update's service, cancels before rollback or current-pointer advancement, recreates the engine, proves inspection failure withholds unmount, then removes the orphan and unmounts on retry. Removing only orphan removal fails the incident test. Go and independent completion reviews PASS; focused race teardown tests pass. Coordinator confirmed this is in scope and directed unrelated pre-existing recovery gaps, if subsequently found, to evidence-backed ideas and documented thread resolution rather than widening this PR. No findings have been deferred.
