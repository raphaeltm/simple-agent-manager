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
- [ ] Run Go tests, race/coverage, build and applicable quality checks; local specialist reviews.
- [ ] Staging fresh VM: substantial-history session sleeps/wakes without degraded snapshot; heartbeat/access/cleanup verified.
- [ ] PR, CI, CodeRabbit, merge, main CI; production release verification instructions. No production deploy.

Public-history measurement: excluding the new default from a synthetic old-history session selects 5,610 commits and a 529,875,430-byte bundle with two snapshot refs. Excluding the retained archive instead selects three synthetic commits and 599 bytes. The two lineages have no common ancestor. This is a local public-repository reproduction, independent of private incident artifacts.

## Bounds and rollout

No increased budget or retry count. Capture must not fetch repository trees or blobs; only ref metadata and batched commit-object checks; missing default ancestry may use capability-verified commit-only refresh, and missing annotated archive ancestry is refreshed only when default history leaves a root uncovered. Existing operation deadline and progress heartbeat remain authoritative. Measure at 512 MiB remote history and at the configured 256 MiB artifact limit; document throughput and the lifecycle budget in PR evidence. Agent source changes rotate the content-addressed release through existing version-aware placement; busy old nodes drain normally. Existing bounded fallback remains their exit.

## Post-mortem

The earlier repair assumed a cached default ref was present and current. Tests covered a valid default and deliberately expected absent-default capture to be self-contained, so missing/stale default behavior remained costly. Add real-git regressions for live-ref resolution and both runtime paths; update rule 78 to require live evidence for any excluded history.

References: rules 39, 54, 62, 78 and 81; tasks/archive/2026-10-03-session-snapshot-sleep-loop.md. Task is committed on the SAM output branch: main is protected and this workspace already has the assigned branch.
