# Stabilize the volume-mount CI fixture Compose resolution

## Problem
The required Devcontainer Volume Mount gate intermittently fails inside the external Docker-in-Docker installer before SAM mount assertions. Keep this repair separate from Instant lifecycle PR #3039.

## Research and preflight
- Exact failed run 46642909477/job142626846117 on #3039 head 2e2856e0778689971b5f05e63381dc3a39731fa0 installs apt moby-compose 5.8.0, selects standalone Compose 5.8.1, then rejects malformed checksum input. Previous run46638044928 had the same symptom; other heads/main passed. No proof of a permanent bad release.
- ci.yml calls scripts/ci/test-devcontainer-volume-mount.sh, which copies the repository, populates a named volume, reads merged devcontainer config and calls devcontainer up with a full override.
- Repository DinD options are empty; upstream defaults dockerDashComposeVersion to latest. Official installer strips v and supports exact three-component versions even though the feature metadata enum lists only aliases. Its checksum curl lacks --fail; a non-checksum HTTP body would reach sha256sum. The failed body was not logged, so its origin is unproven.
- Official 5.8.1 checksum is valid now (HTTP200); 5.8.0 binary independently matches its official checksum. Exact 5.8.0 resolution verified through upstream version-resolution.sh. Pin only the CI merged fixture, preserving upstream checksum enforcement and repository configuration.
- Existing tool ownership: ci.yml owns devcontainers CLI 0.80.2; repository config owns Go versions. No existing Compose pin found in CI.
- Classification: external-api-change, config-only CI tool resolution. Read official feature metadata/install/resolver and Docker release assets before edits. Constitution X/XI/XIII: minimal fixture pin, fail closed, no new runtime settings or secret paths. No public API/docs behavior change.

## Checklist
- [x] Reconcile #3039 head/reviews/comments, all337associations/7pages,28active agents and queued/delegated duplicates.
- [x] Inspect actual failed job and real trigger; verify upstream option and binary/checksum artifacts.
- [x] Pin Compose5.8.0 only in the CI merged fixture; preserve other feature options and runtime source/mount settings.
- [x] Verify actual candidate Devcontainer Volume Mount CI succeeds including creation, shared mount, features and lifecycle; inspect cleanup.
- [x] Complete relevant lint/type/test/build gates and local specialist review; address findings.
- [x] Use documented config-only staging exception if diff remains exclusively CI/tool pinning; no staging/VM allocation.
- [ ] Ready PR, request CodeRabbit once, reconcile every current gate/review before merge; publish evidence to maintenance.pr-shepherd and existing idea01M8RRAJTCMVTQPCG3FSEVHS4F.

## Acceptance criteria
- Real required volume mount job succeeds on corrected candidate; no skipped gate, retry wrapper, checksum weakening or privilege removal.
- Repository devcontainer and SAM runtime/resource/scheduling/concurrency defaults unchanged; nested Docker/Compose remain supported.
- Independent task-completion and config review pass, all arrived findings addressed, all applicable CI green before merge.

## References
https://github.com/raphaeltm/simple-agent-manager/actions/runs/46642909477/job/142626846117
https://github.com/devcontainers/features/blob/main/src/docker-in-docker/install.sh
https://github.com/devcontainers/features/blob/main/src/docker-in-docker/scripts/version-resolution.sh
https://github.com/docker/compose/releases/tag/v5.8.0

## Validation evidence
- Actual corrected-candidate Devcontainer Volume Mount job142641460784 in run46647137280 PASS on726bc668eee7e1bc544f9c5fe9ff204601dd73f9: Compose5.8.0 checksum OK; devcontainer creation, named volume/workspaces, no recovery marker, features, lifecycle dependencies/build artifacts passed; container+volume+host clone cleanup complete12:37:57UTC.
- Independent test-engineer validated actual logs and executed actual-builder controls: defaults/latest/extra options pin correctly; deep equality preserves features/options/privileged/capAdd/securityOpt/mount/image/env/user/lifecycle; missing config/runtime and read errors fail closed. Origin/main pin assertion fails, candidate passes.
- Constitution/doc-sync reviews PASS. GitHub Codex currenthead no findings; Sonar0new issues. Local lint23/23, typecheck38/38, build19/19 PASS. Root suite41/41 tasks PASS: API1214files/18893tests passed,4files/8tests skipped; web439files/5602tests passed.
- CodeRabbit requested once at ready12:32UTC; request46647149737 failed401; bot also reports review skipped. Best-effort step satisfied, no retrigger.
- Task-only main push was rejected by branch protection; task evidence travels through this PR without bypass.

- Independent task-completion review: A/B/C/F PASS, D/E N/A, no implementation findings. Final head checks and release reconciliation remain required before merge.

## Release status at archive
Implementation and substantive completion validation are complete (independent completion-review A/B/C/F PASS, D/E N/A). Final-head CI/review reconciliation, merge and completion reporting remain explicitly pending in PR #3040; this archive does not claim release gates passed. No implementation changes are pending.
