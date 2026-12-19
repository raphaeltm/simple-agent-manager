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
- [x] Staging deploy green; reproduced failed apply → Pause and node Delete → Start with a real volume, at most one VM; cleaned all resources and verified strict termination and D1 absence.
- [x] PR note on idea 01M822HR6XW0QG3QX5SSYR05V8; complete idea only after production deploy.
- [ ] Merge gates/CodeRabbit; production deploy and read-only version ancestry check plus D1 orphan attachment query; report to coordinator.

## Acceptance and release constraints

All user acceptance criteria apply. No production data repair. Existing staging-health waiver ask is 01M8R81V4Q5376Y1TCTW1AQMZ6; do not duplicate. PR URL, deployment outcome, and production query result required in final report.

## Review and validation evidence

Go server/deploy race suites pass. Targeted API: 128 tests pass in 5 files. Final root lint (23 tasks), typecheck (38), test (41) and build (19) pass. API: 1214 files passed/4 skipped, 18901 tests passed/8 skipped; web: 439 files/5602 tests pass. Regressions verified discriminating: missing-engine route returned 404 before change; real DELETE left the matching volume attached; bypass fetch locks makes both fetch barrier cases fail; remove callback lifecycle guards makes all four stopping/stopped refusal cases fail. Reviewers initially found mounted-filesystem recovery and late heartbeat apply gaps; both fixed and re-reviewed PASS. Caddy reload failure retry also fixed with regression coverage.

The agent now recovers the canonical disk-backed engine before teardown. Its mutex covers payload fetching and apply, so teardown cannot be overtaken by a fetched payload. Stopping/stopped environments refuse new release and route-config payloads at the API boundary, including for old agents; interpolation-env reads remain available for cleanup. Persisted mount roots from failed-initial releases are retried. Caddy cleanup retries after partial failure. Engine lifecycle, fetching and Caddy methods were extracted to keep source files under the size budget.

PR: https://github.com/raphaeltm/simple-agent-manager/pull/3037. Task-only direct main push was rejected by GH013; tracking ships through this PR. Existing SAM-isolated output workspace reused.

Ready for review 2026-12-01 10:12 UTC. CodeRabbit label request fired trusted workflow 46624320967, but configured PAT returned HTTP401; bot reports Review skipped/Bot user. No duplicate trigger or waiver requested. Sonar duplication finding in extracted engine fetch methods addressed with one shared authenticated HTTP helper; focused fetch/routes/teardown race tests pass. Staging2 slot reserved for10:53:44 UTC. No test resources created.

## Final review follow-up

Retained fixes and independent reviews PASS:

- Docker inventory uses its own CLI executable, independently of Compose wrappers.
- Fresh partial release writes clean up only directories owned by the failed write; prior/corrupt state remains fail-closed.
- Missing-engine recovery skips startup network reconciliation before request-bounded teardown.
- Verified failed-initial release metadata permits graceful cleanup before the independent Docker absence check.
- Explicit teardown removes project orphans left by an interrupted update; generic apply/revert down behavior is unchanged.
- Fetch and apply share the lifecycle mutex. Busy applies return prompt409, while concurrent heartbeat retirement and explicit Pause coalesce on one teardown result; joiners honor their own deadlines.
- Saved mount cleanup and Caddy reload can be retried after partial failure.

Regression discrimination covers authenticated missing-engine404 on main, real SQL DELETE attachment release, stopping/stopped callback guards, fetch-lock barriers, failed writes, Compose wrappers, bounded recovery, signed failed-first-apply and interrupted-update restarts, orphan removal, and real heartbeat/HTTP teardown overlap. The original full root suite passed. Final scoped full API JSON reports success=true,18903 passed/0failed/8pending; Go race server167.030s/deploy4.117s pass; root lint23/typecheck38/build19 pass. Current e2b4505 CI46636658608 attempt2 green (27success/11skipped), Codex current review no findings.

## Bounded legacy-agent deferral

Idea **01M8RNDBHW7AKBSZ38SCHTBKD8** tracks the already-delivered legacy payload race from Codex comments4752495186 and4753042809. Main6f6b51eb2 already fetches a payload before acquiring Apply's mutex (engine.go556) while teardown locks only Apply (line79), so an old binary can apply a previously fetched payload after acknowledging teardown. This PR fixes fresh agents and rejects new stopping/stopped fetches, while preserving old successful teardown responses and old missing-engine404 refusal.

The automatic managed-VM deletion fallback was removed after coordinator review under Simplest Viable Solution. Its exact-credential absence checks and scheduled retries widened this task and introduced a post-delete retry-authority gap (comment4753271219); removing that path eliminates the introduced gap. Node provider deletion, strict teardown and cleanup services now match main byte-for-byte; the core deletion-result providerInstanceId propagation remains. Blanket rejection of healthy legacy agents would regress an existing successful protocol path, so it was not added. The wider legacy race is documented rather than claimed fixed. Future work must preserve credential identity and shared-node safety.

## Historical release state (2026-12-01)

PR https://github.com/raphaeltm/simple-agent-manager/pull/3037 at e2b4505ccdfeed249800b17d10f72459edab830e. CI/reviews/quality pass; CodeRabbit skipped. Final staging46636660327 deployed API/Web/exact agent but failed known GitHub-runner Health Check. No coordinator-relayed human waiver; merge held. Production deploy/version/query and idea completion remain pending.

Live staging2: first fresh node01M8RPSMZHPGKGBRPZ2QC11G1Q heartbeat/exact e2b, failed first apply compose pull11:49:33 on nonexistent image. UI Pause passed agent teardown then hit pre-existing GCP five-second node-cleanup timeout (tasks/backlog/2026-11-11-gcp-deployment-node-teardown-5s-timeout.md); retry200 stopped/nodeDeleted11:54:41. Strict termination11:54:40.408; independent GCP exact-name GET404 proves first VM gone. Browser dashboard/project/deployments/settings passed with zero page errors. One Hetzner attempt rejected before provisioning by GCP-only effective pool; no Hetzner VM/volume created. Live volume path unavailable; real-SQL route controls pass.

Start again200 created second node01M8RQAE1VX2ES5W9Y87SS9EZ6. Exact e2b heartbeat11:59:45 but D1provider_instance_id=NULL. Real DELETE twice409/unconfirmed termination, matching separately tracked PR3038. Read-only GCP exact-name GET proves VM1447154225156131703 RUNNING in sam-staging-infra/us-central1-a, name node-01m8rqae1vx2es5w9y87ss9ez6, created11:55:04.445UTC. At most one VM maintained; no further VMs per coordinator. Environment01M8RPRXV80C6JSW2YXKYFA6QH, existing project01M7M62YQ2XRZ6HYT1VYJ3WDS2(preserve), volumesGET empty.

Coordinator accepted bounded live evidence and authorized handoff to PR3038 task01M8RFDY60727B09ZD5N22S9RQ to deploy its reviewed branch then supported SAM cleanup and exact provider absence. Cleanup confirmation pending; do not claim all resources gone. Lease release workflow46642322733 dispatched; queuehead chatSleep task01M8RB58VT6QD0YHPGQ0EWHSZK notified to coordinate/yield. No D1 edits, borrowed secrets, provider writes with viewer, or further VMs. Original idea remains open until actual production shipping.

## Cleanup confirmation 2026-12-01 12:39 UTC

PR3038 recovered the exact lost provider ID through supported SAM cleanup; node DELETE returned200 and strict termination proof is12:31:17.390UTC. Independent read-only D1 at12:39:44 confirms secondnode deleted and termination marker, test environment count0/test deployment volume count0/preserved existing project count1. Independent exact GCP GETs12:39:46 return structured404 for BOTH created VM names. All test resources are gone. Lease release46642322733 succeeded; it is a release-only workflow and does not satisfy the still-red actual deployment46636660327. No further VMs created. Live volume/Delete→Start gap accepted by coordinator because of effective pool/GCP limitations; no production verification or idea completion before shipping. Merge remains held for green staging or coordinator-relayed Raphaël waiver.

## Release audit correction

Shepherd audit e0f11d64 (2026-12-01) correctly separates the runner-health waiver from original feature acceptance. Live volume release and Start-after-delete remain unverified/merge-blocking. Agent coordinator acceptance of bounded nonvolume GCP evidence is not a human waiver. Keep this criterion open even if the runner waiver is granted; use a supported effective volume provider in bounded leased staging verification after release prerequisites, without changing shared defaults. All prior test resources are gone. Real SQLite route coverage remains valid but does not substitute for the live criterion.


## Release verification resumed 2026-12-08

Current code candidate `8d39e873359c1352b0b9220b3d0dc6fce7dcf11d` merges current main, including #3014 Health Check and #3063 lint fixes. Actual staging2 deployment [48051636901](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48051636901) succeeded, including Health Check and 12 smoke tests. No waiver is used. Refreshed local lint23/typecheck38/build19, focused Go race tests, Go/API reviews, and implementation completion review pass. Current-head Codex review has no findings; all ten prior review threads remain resolved. Full CI is still completing.

The supported live volume path is an isolated artifacts project owned by the existing bootstrap admin with no user/project cloud credential or pool override, inheriting the installation Hetzner credential/pool. No shared settings or credentials were changed. Project `01M9ARH6DM120ERDF6JVZQ7JS6`, environment `01M9ARHSP8B1ZPHEA4YBN227SQ`, volume `pgdata` / Hetzner `107797642` (10 GB, hel1). One CX23/hel1 placement failed with412 before VM allocation; an explicit service reservation selected CX33/hel1. At most one VM exists at a time.

- Fresh node `01M9ARNVNQF0NH5JS0AMQPGH0M` / server `179556055` reported exact candidate version and healthy HTTPS. First heartbeat12:08:04 followed about three minutes of provisioning. Its first actual apply failed12:09:19 on the deliberately missing nginx digest, with no previous release to revert. Playwright Pause initially returned409 while an automatic retry held the lifecycle mutex; D1 still showed the volume attached and node running. UI retry completed200/stopped12:10:47, detached one volume without warnings, and deleted the node. D1 confirmed volume available/attached-server NULL and strict VM termination12:10:46.757 before replacement creation. The reviewed screenshot showed saved data stored, not attached; zero page errors.
- Valid nginx release3 was submitted while paused. Real UI Start200 created node `01M9AS3W9C9FK0632835F1Y4X9` / server `179556986`12:12:37.548, and the same disk attached12:12:44.642. Fresh exact-version agent heartbeat arrived12:16:54; UI showed Live v3 and HTTPS returned200 with the nginx welcome page.
- Real `DELETE /api/nodes/01M9AS3W9C9FK0632835F1Y4X9` returned200. D1 confirmed `pgdata` available/attached-server NULL12:18:14.445, environment stopped/node NULL, and strict VM termination12:18:13.285. This verifies the actual live deletion adapter releases the volume.
- Real UI Start immediately after deletion returned200 with node `01M9ASF90C43QB2H7XD6AG96AH`, without an already-attached error. The same provider volume attached to new server `179557842`12:19:00.731. Fresh exact-version agent heartbeat arrived12:21:05.099 and HTTPS served the nginx welcome page with20012:22. The UI showed saved data in use and no page errors; its summary still awaited the next heartbeat, so the direct app response is the runtime proof.

Production deployed-version ancestry, read-only D1 orphan query, original idea completion, and coordinator report remain post-shipping requirements. No production rows will be modified.


### Final live cleanup 2026-12-08 12:23 UTC

The third node DELETE returned200; strict provider runtime termination is12:23:05.628. Environment DELETE returned200 with `volumesDeleted:1` and no warnings, deleting provider volume107797642 through the supported volume adapter. The isolated artifacts project DELETE returned200. Read-only D1 at12:23:35 confirmed all three node tombstones are deleted with provider-instance NULL and their distinct strict termination records; test environment, volume and project counts are each0. Owner GET `/api/nodes` is empty. The failed initial placement created no VM/node row. Every created resource is cleaned up; no shared setting or credential was changed. The previous Dec1 resources also remain cleaned up.

Live acceptance is complete. Remaining release gates are final PR CI/reviews and deployment monitoring. The production version/D1 query and idea completion remain post-deploy work, never justification to alter production rows.

Final completion review: implementation and live staging acceptance PASS; independently inspected Pause/Delete/Start/exact-agent/nginx and cleanup artifacts. No additional premerge code/test gaps. Production/version/D1/idea-complete work remains open until actual shipping.
