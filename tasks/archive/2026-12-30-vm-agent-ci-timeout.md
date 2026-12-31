# Give VM Agent Test enough time

## Problem and research

The 25-minute job limit cancelled PR #3393 run 52763213458 after its recorded tests passed. Main run 52736513042 reached about 24 minutes on 2026-12-30. Raise the aggregate limit to 40 minutes, leaving 15 minutes above the cancellation and 16 above the observed successful maximum. Preserve every test and per-package Go timeout.

All open PR file lists and the workflow patches in #3409, #3382 and #3354 were checked before editing; none changes this limit. Active SAM task search and agent list found no competing timeout task. Use the existing isolated SAM branch. Task tracking travels with this PR because main requires PR checks.

## Preflight and scope

CI configuration only (`infra-change`), with its adjacent comment; no application behavior, dependency, interface or state transition changes. No model or new regression test is needed for a scalar job budget. Secret Scan must select CI proof and the changed job must pass on the ready PR. No staging reservation or video. If the check asks for staging, stop and report before reserving.

## Checklist and acceptance criteria

- [x] Check duplicate PRs and active tasks before editing.
- [x] Change only VM Agent Test aggregate timeout (25 to 40) and its stale adjacent comment.
- [x] Preserve test commands, package timeouts and shard script.
- [x] Compare per-package timings across early and late main runs; record a SAM Idea for a demonstrated cause, otherwise describe the limits of the variance evidence.
- [x] Complete local checks and local specialist/task-completion reviews.
- [ ] Confirm Secret Scan selects CI proof on the ready PR and VM Agent Test passes.
- [ ] Request CodeRabbit manually and resolve any review findings; check final-head SonarCloud and every required gate.
- [ ] Merge and watch the merge commit's main CI to completion, including VM Agent Test.

## Validation and findings

Local specialist review passes task-completion and constitution checks, including independent review of the profiling findings. Lint (22 tasks), typecheck (36), build (18), Prettier, whitespace and secret-readback checks pass. Initial broad tests hit an existing cloud-init fixture's 5-second timeout while local checks ran concurrently; the serialized full retry passes (39 tasks), including 21,122 API tests and 6,248 web tests. Existing configured skips remain unchanged. Parsed YAML comparison confirms only the aggregate timeout differs from main. No test settings changed.

Seven main logs localize sustained growth to ACP (early 100–118 seconds, late 235–239) and machine (early 91–129, late about 247), while bootstrap stays near 43–51 seconds. ACP growth follows recovery and writable-state coverage; machine growth begins with account-clear/sweep coverage in #3371 and repeats on the next main. This points to added/changed test workload alongside runner variance; per-test profiling is needed to establish exact attribution. Existing logs give package totals rather than individual successful test times. SAM Idea `01MB3Q1Y0ZGEM7PV442HNKJMWG` records all seven timing rows and a profiling/fixture optimization proposal. No performance fix belongs in this PR.

PR: https://github.com/raphaeltm/simple-agent-manager/pull/3413. Ready CI, proof selection, merge and main CI remain pending; do not infer completion from this implementation record.

Separate local profiling (Go 1.26.12, `-race -count=1 -json`, unchanged source and assertions) confirms material added work: 37 new ACP test names take 87.933 seconds; 160 new machine test names take 139.406 seconds. One ACP state-startup test takes 42.20 seconds, mostly two credential-failure scenarios exhausting the real retry budget; one new launchd record test takes 24.47 seconds. The Idea proposes fixture-specific retry configuration and profiling setup/waits while preserving assertions and dedicated retry-timing coverage. These are local measurements, not an exact decomposition of GitHub step time.

## References

- `.github/workflows/ci.yml`, `vm-agent-test`
- `scripts/quality/staging-video.md` (known-job timeout settings use CI proof)
- `.claude/rules/05-preflight.md`, `.claude/rules/25-review-merge-gate.md`
