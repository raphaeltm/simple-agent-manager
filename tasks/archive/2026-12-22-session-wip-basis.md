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
- [ ] Reverify the final agent build on a fresh VM and private Instant session after the late workspace-identity fix; prior VM round trip and cleanup passed below.
- [ ] PR, CI, CodeRabbit, merge, main CI; production release verification instructions. No production deploy.

## Verification and delivery

Root lint, typecheck and all 19 build tasks passed on the earlier candidate; this repair changes no TypeScript runtime code. Local aggregate TypeScript tests had load-sensitive failures; isolated affected web tests passed. Prior-head GitHub CI runs 51001727835 and 51006129251 passed every applicable API, package, Go and quality job before the late authentication fix. Local Go, test, constitution, documentation and completion reviewers passed; the external Codex cancellation finding was fixed, tested and resolved. CodeRabbit skipped review after terminal request startup failures; its best-effort gate is complete. After the authentication fix, the complete clean-environment Go suite passed again (server package 125.985 s), as did build, vet, authenticated capture/restore race tests and the independent review/mutation checks. Final-head CI and new-build staging remain pending.

Staging2 installation job 954a13acfbf66bd3c9305a32fccfed18 deployed commit 7d354fcd0cb3e4eb466b4a419cac25c762d759bc. A fresh 2-vCPU/4-GB VM reported the exact required agent release 869227e2ea3001f886df0a4fa593dc56e39f91dd and a current heartbeat. The isolated test repository held 64 MiB of deleted published history, an absent cached default ref, a local commit, staged and unstaged edits, an untracked file and a HOME marker. Sleep produced available/none with a 1,110-byte WIP artifact and 542,720-byte HOME archive. Wake created a replacement workspace and reported restored; exact branch, HEAD, local-commit content, index diff, worktree diff, status, untracked bytes and HOME marker matched the recorded state. The browser displayed AWAKE and both terminal connections succeeded.

Dashboard, project and settings pages rendered without page exceptions. The test account's preexisting GitHub-not-connected lookups produced unrelated 403 console noise, tracked separately in SAM idea 01MAEBN8KWFFAY8CX5H4Q69H19. Staging2 persisted-error noise checks passed; Workers telemetry was unavailable to the credential. No blanket clean-console or telemetry claim is made.

Cleanup stopped the test chat and removed its replacement workspace, deleted the VM and isolated project/profile/repository, and confirmed an empty node list and absent test project. The browser test session was signed out and the installation slot released after verification.

A later external review found that the new standalone remote probe inherited process environment without the trusted workspace identity required by the production Git credential helper. Real authenticated HTTP Git regressions reproduced WIP degradation through hibernation with both absent and stale inherited identity. Capture, advertisement, filtered refresh, local filtering and prerequisite restore now reuse the existing workspace-scoped command builder and launch identity. The same regressions recover exact unpublished state from a fresh repository; independent mutations of probe, refresh and restore scoping fail at the intended boundaries. The fixture uses unique workspace IDs to isolate credential-helper state across processes. The final agent build must repeat staging verification, including private Instant Git, before merge.

Sonar's eight cognitive-complexity findings were reviewed as maintainability work, including existing orchestration and scenario-heavy new tests; no missing correctness branch was identified. Follow-up SAM idea 01MAEDFN2QGPES15MJCGYF8Z5Q preserves that work without adding cosmetic runtime changes to this repair.

The remaining unchecked delivery item is the final workflow gate, intentionally tracked in PR #3192 and local workflow state: current-head Sonar result, final CI after task archival/evidence, merge, and main CI. Production remains owner-approved only. Both requested private follow-up ideas have the PR link and remain open until production verification. After the next release, identify nodes reporting its exact agent release, observe completed snapshot traffic, and check privately for recurrence of the two supplied degradation signatures; do not infer success from zero errors without actual captures. Never run Deploy Production.

Public-history measurement: excluding the new default from a synthetic old-history session selects 5,610 commits and a 529,875,430-byte bundle with two snapshot refs. Excluding the retained archive instead selects three synthetic commits and 599 bytes. The two lineages have no common ancestor. This is a local public-repository reproduction, independent of private incident artifacts.

## Bounds and rollout

No increased budget or retry count. Capture must not fetch repository trees or blobs; only ref metadata and batched commit-object checks; missing default ancestry may use capability-verified commit-only refresh, and missing annotated archive ancestry is refreshed only when default history leaves a root uncovered. Existing operation deadline and progress heartbeat remain authoritative. Measure at 512 MiB remote history and at the configured 256 MiB artifact limit; document throughput and the lifecycle budget in PR evidence. Agent source changes rotate the content-addressed release through existing version-aware placement; busy old nodes drain normally. Existing bounded fallback remains their exit.

## Post-mortem

The earlier repair assumed a cached default ref was present and current. Tests covered a valid default and deliberately expected absent-default capture to be self-contained, so missing/stale default behavior remained costly. Add real-git regressions for live-ref resolution and both runtime paths; update rule 78 to require live evidence for any excluded history.

References: rules 39, 54, 62, 78 and 81; tasks/archive/2026-10-03-session-snapshot-sleep-loop.md. Task is committed on the SAM output branch: main is protected and this workspace already has the assigned branch.
