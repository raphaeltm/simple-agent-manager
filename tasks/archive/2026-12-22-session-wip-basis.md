# Preserve session WIP without bundling published history

## Problem and preflight

Classification: business-logic-change, infra-change, docs-sync-change.
Sleep snapshots can pack published Git history into WIP, consuming the shared artifact budget. Preserve staged, unstaged, untracked and unpublished commits while leaving room for HOME. Keep bounded sleep cleanup, artifact budgets and old snapshot compatibility.

## Research

`session_snapshot_bundle.go` excludes only the cached origin/HEAD commit. Real-git regression fixtures with 8 MiB of deleted published history produce ~8.39 MB bundles for tiny local edits when that ref is absent or stale. A changed default can also make the old history disjoint from the excluded graph. Cached remote refs alone do not prove remote availability; deleted branches must remain inside WIP. Existing restore fetches prerequisite commits before importing the two snapshot refs. Both runtime capture paths share the basis helper.

Trace: hibernateSessionSnapshot → snapshotArtifactCapture → standalone/container WIP builder → upload → manifest completion; restore → ensureSnapshotBundlePrerequisites → bundle fetch → restore saved HEAD/index/worktree. Protocol stays v1; self-contained legacy bundles remain readable.

## Plan / acceptance

- [x] Reproduce missing/stale/changed default with small local work and large history; record synthetic size and composition.
- [x] Use live remote advertisements and batched local object checks; never trust stale branch refs or download repository history during capture.
- [x] Preserve HOME before allocating remaining budget to WIP; reject oversized WIP before upload in both runtimes.
- [x] Prove exact staged/unstaged/untracked/local-commit round trips in both runtimes, including deleted remote and absent/changed default refs.
- [x] Verify budget rejection through real hibernation entry point and honest degradation.
- [x] Run Go tests, race/coverage, build and applicable quality checks; local specialist reviews.
- [x] Reverify the final agent build on a fresh VM; attempt private Instant validation, recording the independent startup blocker and authenticated-helper regression proof below.
- [ ] PR, CI, CodeRabbit, merge, main CI; production release verification instructions. No production deploy.

## Verification and delivery

Root lint, typecheck and all 19 build tasks passed. Local aggregate TypeScript tests had load-sensitive failures; isolated affected web tests passed. GitHub CI supplies complete aggregate verification. Integrated-head CI [51012899671](https://github.com/raphaeltm/simple-agent-manager/actions/runs/51012899671) passed all applicable API, package, Go and quality jobs. The complete clean-environment Go suite passed all 31 packages after the authentication repair and again after integrating main (server package 134.470 s); build, vet, race and independent mutation checks passed. Local Go, test, constitution, documentation and completion reviewers passed. Both external Codex findings were fixed, tested, replied to and resolved; the integrated-head review completed without findings. CodeRabbit skipped review after terminal request startup failures, completing the best-effort gate.

Staging2 installation job 672eda3b888ca6820c4f4fb12207135f deployed commit d78d31e66b0f74732e4d76259e3e3eee22787e07. No existing nodes remained before deployment. A fresh 2-vCPU/4-GB VM reported exact required agent release 2e5201c52d0dce5cba8165573bd60898ce825c6e, agent-ready status and a current heartbeat. The isolated private repository held 64 MiB of deleted published history, an absent cached default ref, a local commit, staged and unstaged edits, an untracked file and a HOME marker. Sleep produced available/none with a 1,107-byte WIP artifact and 542,720-byte HOME archive. Wake created a replacement workspace and reported restored; exact branch, HEAD, local-commit content, index diff, worktree diff, status, untracked bytes and HOME marker matched the recorded state. The browser displayed AWAKE and both terminal connections succeeded.

Dashboard, project and settings pages rendered without page exceptions. The test account's preexisting disconnected GitHub state causes unrelated installation-lookup console noise, tracked separately. Final persisted-error checks identified diagnostic boot-log throttling during provisioning; this unchanged callback path is tracked separately, and the snapshot round trip still passed exactly. The legacy noise check's telemetry endpoint was unavailable, but the current Cloudflare telemetry API was read successfully for diagnosis. No blanket clean-console or clean-noise claim is made.

Two bounded private Instant launches failed before agent startup due to the independent preexisting issue in [the retained backlog task](../backlog/2026-12-22-instant-baked-artifact-missing-after-deploy.md). No live Instant snapshot pass is claimed. Real authenticated HTTP Git regressions use the production-rendered credential helper and real credential exchange, reproduce WIP degradation with absent or stale inherited workspace identity, and prove capture, unseen-default filtered refresh and exact restore into a fresh repository. Independent mutations of probe, refresh and restore scoping fail at the intended boundaries. Standalone Git now reuses the trusted launch workspace identity through the existing command builder.

Cleanup stopped the VM and both failed Instant chats, removed their workspaces/nodes, deleted the isolated project/profiles/repository, confirmed no nodes or test project remained, and signed out. The installation slot was released after cleanup.

The preceding authentication-fix Sonar analysis passed with no bugs or vulnerabilities and 13 maintainability findings. Cognitive complexity, repeated command literals and the deliberate background cleanup context were reviewed; simplification remains separately tracked. Final documentation-only commit analysis/CI, merge and main CI remain workflow gates.

Production remains owner-approved only. Both requested private follow-up ideas have the PR link and remain open until production verification. After the next release, resolve its included VM-agent release, identify nodes reporting that exact version and record their first ready time. Observe at least 30 minutes with actual completed snapshot/sleep traffic, privately query the two supplied degradation signatures since that ready time on those nodes, and require no recurrence plus completed available/none captures. Separate old busy nodes still draining. Without capture traffic, verification remains pending. Never run Deploy Production.

Public-history measurement: excluding the new default from a synthetic old-history session selects 5,610 commits and a 529,875,430-byte bundle with two snapshot refs. Excluding the retained archive instead selects three synthetic commits and 599 bytes. The two lineages have no common ancestor. This is a local public-repository reproduction, independent of private incident artifacts.

## Bounds and rollout

No increased budget or retry count. Capture must not fetch repository trees or blobs; only ref metadata and batched commit-object checks; missing default ancestry may use capability-verified commit-only refresh, and missing annotated archive ancestry is refreshed only when default history leaves a root uncovered. Existing operation deadline and progress heartbeat remain authoritative. Measure at 512 MiB remote history and at the configured 256 MiB artifact limit; document throughput and the lifecycle budget in PR evidence. Agent source changes rotate the content-addressed release through existing version-aware placement; busy old nodes drain normally. Existing bounded fallback remains their exit.

## Post-mortem

The earlier repair assumed a cached default ref was present and current. Tests covered a valid default and deliberately expected absent-default capture to be self-contained, so missing/stale default behavior remained costly. Add real-git regressions for live-ref resolution and both runtime paths; update rule 78 to require live evidence for any excluded history.

References: rules 39, 54, 62, 78 and 81; tasks/archive/2026-10-03-session-snapshot-sleep-loop.md. Task is committed on the SAM output branch: main is protected and this workspace already has the assigned branch.
