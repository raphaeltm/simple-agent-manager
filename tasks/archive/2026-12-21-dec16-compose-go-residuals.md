# December16 compose-go continuation

> **Archived 2026-12-28 (weekly reconciliation):** shipped in #3185 (`3d4d3400b777`, merged
> 2026-12-21, `main` CI green).

Continue the existing December16 cohort (#3147–3163); this candidate replaces the unmerged #3151 after the Git history restart. The other three closed originals remain owned, unshipped work. Original branches and Library evidence stay preserved. Cohort progress remains 13/17 finalized.

## Problem and research

At candidate preparation, main f2ed70a6 still used compose-go 2.17.0 and lacks the reviewed installer diagnostics and two CI fixture-cache steps from #3151 head 55b3f447644c3ead6671209f7fedabb137e9194f. Port these intended changes onto the new history without restoring an old tree or reverting newer deployment guidance.

- Official [2.18 release](https://github.com/compose-spec/compose-go/releases/tag/v2.18.0) changes include include/extends resolution and resource retention. Its [module](https://github.com/compose-spec/compose-go/blob/v2.18.0/go.mod) requires Go 1.26.11; SAM retains Go 1.26.12.
- Actual consumers are the bounded `internal/publish/contextcollect` loader/template paths. Existing tests exercise includes, jobs, hooks, remote/path refusal and secret placeholders through `Collect`.
- Installer `processRunner` retains bounded recent output, but a Dockerfile wrapper displaces the useful failure. A fixed public step label and shell exit must survive without command text, URLs, environment values or private output.
- VM integration and volume tests need the existing HTTPS Docker cache helper before fixture preparation. Preserve all image pins and assertions; exclude old automatic-production comments.
- Source preparation can proceed while auth #3174 finishes; next release is serialized after that owner's merge and main CI. Production updates now require owner approval on the installation service; do not dispatch the emergency workflow.

## Checklist and acceptance

- [x] Reconcile all 448 associations, active owners and open PRs; no duplicate candidate.
- [x] Port only compose-go manifest/checksum, fixed summary, integration, real child-process regressions and two cache steps; preserve branches and newer source.
- [x] Demonstrate diagnostic regression on current main before implementation: 7 failures, 11 passing controls. After implementation: full installer suite 317/317 passed across 12 files.
- [x] Deploy TypeScript/lint/format and secret-readback guard passed; installer 317 and cache/workflow 78 tests passed; Go race 4,623 passed / 34 skipped, vet/module verification/build passed. Full repository build 19 tasks, lint 23 and typecheck 38 passed. Initial broad-load installer timeouts and one async web lookup failure are retained in PR/Library evidence; entire same-default installer (644 passed / one skipped), web (5,658 passed) and API (19,282 passed / eight skipped) suites then passed, followed by all 41 matching root tasks from cache. No assertion, timeout or worker settings changed.
- [x] Independent Go/test, security/constitution and scoped source-completion reviews passed with zero findings. Runtime, CI and release qualification remain pending.
- [x] Published replacement #3185, marked ready and requested CodeRabbit once through the label at 19:08 UTC. Its two automatic trusted runs ended `startup_failure`, with bot-user review skip; no review was received or retriggered. Codex found no issues and Sonar reported zero new issues/hotspots.
- [x] Independent Go/security reviewers accepted prior identical-component VM proof without another paid trial. Current exact candidate deployment, full smoke and canonical noise passed separately; coverage limits and cleanup are recorded below.
- [x] Auth merge/main CI passed; candidate edfc full ready CI 50877033779 passed all jobs. Current feedback pages are exhausted, with no review threads or findings.
- [x] Final candidate completion review passed A/B/C/F, D/E N/A. One stale Library current-summary finding was addressed and reread; no remaining findings.
- [x] Final evidence-only head CI 50880987593 passed; #3185 merged as 3d4d3400b7776cdf5541900aefda9d9003985d35. Exact merged-main CI 50883552407 and CodSpeed 50883552422 passed, all 37 reported checks terminal without failures. Original branches/history preserved; original #3151 supersession comment 7924718506 posted once after duplicate check. Cohort14/17; #3155/#3161 and #3156 remain unshipped. Production was not deployed and remains separately owner approved.

## Preflight and documentation

Classes: external-api-change, infra-change, security-sensitive-change. Data trace: publish request → context collector → compose-go with local bounded resource loader → archive; installer command stderr → 64 KiB recent buffer → failure tail → installation service owner diagnostics. Keep existing capture/timeout/resource/profile defaults, private-output withholding, node VM boundary and nested containers. Fixed diagnostic labels and Unix status are public metadata, not configurable business settings. CI reuses the established public mirror endpoint and helper.

No new public API, configuration, infrastructure resource or self-host setup prerequisite. This task and the PR describe the operator-visible diagnostic change. Reported command context is not proof of the historical remote failure's root cause. The original cohort task remains available on its preserved output branch; do not import its large historical tree into current main.

## Current-main and runtime proof review

Auth #3174 merged as f6b7c45d87a8ac6e83c2eb6aadbbf941b69cde11; exact main CI 50873204585 and CodSpeed passed. Independent review found zero overlap between its 15 paths and this candidate, with collector/installer contracts unchanged; normal composition and current synthetic-merge CI remain required. Independent Go/security reviews confirmed the identical VM-agent tree and release b2f199186ef94fd7b686b1b720cb4ba4a868b2c3 retain the prior real collector/heartbeat/access/strict-cleanup proof (52 passes, one named scale skip). This is not current candidate staging/noise verification; no repeat VM trial is justified. Current staging deployment, full smoke and canonical noise completed as recorded below.

## Current candidate staging and cleanup

Normal primary installation-service job `83f786a6c39e431ca76d5c7adab90446` completed at 19:21:35 UTC for `edfc8489b9b21875a1bde5cf60bb0b79734624a4`. The initial monitor expired normally (exit 75); a fresh token followed the same job, without another deploy. Independent Cloudflare metadata confirmed version `c92d9140-bb7c-4d55-9fe0-221d5fb95845` at 100%, exact commit tag and expected agent release `b2f199186ef94fd7b686b1b720cb4ba4a868b2c3`.

Standard full smoke passed 12 tests, with the named opt-in admin performance audit skipped. This includes Amp catalog/settings, dashboard, health/CORS, authentication/navigation and settings tabs. Preflight session revocation/absence passed, and the unchanged browser fixture revoked each owned session and checked the original cookie against the server during successful teardown. Post-smoke D1 inventory showed zero non-deleted nodes on both installations; no new VM was created. Normal staging release completed at 19:26:20 UTC, with holder none and empty queue, after all live checks and own cleanup.

Canonical noise check exited zero with unchanged 24-hour window and threshold 10: no significant persisted D1 repeated errors or severity mismatches. Workers telemetry remains unavailable with HTTP 403, an explicit coverage gap. Historical noise failure (18 occurrences) remains in the prior receipt; absence from the current window does not establish a fix for the historical root 503, which remains unresolved. Source, local recovery and runtime receipts are in [Library evidence](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MACZ8SW81P5W5NP5RXG7PQ0E).
