# VM Agent CI budget and independent reproducible builds

## Problem

The VM Agent Test job hit its 20-minute deadline after its race tests and real adapter tests passed. A slow checkout consumed 3m43s instead of 7s; three-environment reproducibility builds then exhausted the shared deadline. One authorized retry passed in 16m11s, leaving insufficient margin for current test growth. Parent task 01MAT689Y04HJPDHQ1PPS3RB9H explicitly requested this follow-up regardless of retry outcome. Idea: 01MAVNF0WG4MQGXW7XQQJVG21A.

## Research

- `.github/workflows/ci.yml` VM Agent Test currently runs the race suite, pinned real adapter checks and reproducible-build script under one 20-minute cap.
- `scripts/ci/verify-vm-agent-reproducible-build.sh` is self-contained and builds three clean-cache environments; it needs checkout and Go, not adapter installation.
- The required aggregate Durable Object Workers job must depend on any extracted job. Preserve the existing vm-agent path selection and ready/draft semantics.
- Main runs: pre-3303 race step 7m24s; after 3303 9m33s; final 3305 10m00s. These include compiler/cache/runner effects, so controlled Go JSON measurements must distinguish actual test growth from wall-clock differences.
- Relevant lessons: rules 62 (real triggers/discrimination), 81 (budget arithmetic), 83 (no secret readback); existing aggregate gate commentary documents skipped/cancelled-check holes.

## Plan and acceptance

- [x] Measure sequential per-package/per-test Go JSON on main and the pre-3303 baseline; retain only timing metadata, never raw logs or credentials.
- [x] Identify actual growing tests and any real-time waits; only change test timing if the original discrimination remains proved. No agent behavior changes.
- [x] Derive explicit job deadlines from measured normal times, observed slow checkout and stated headroom.
- [x] If a plain move, extract the unchanged reproducibility command into an independently required job with identical selection between the two jobs and unchanged draft skipping; expand main/workflow/release coverage explicitly.
- [x] Verify workflow syntax, path selection, aggregate rejection of a failed extracted job, and unchanged reproducibility coverage. Run applicable quality checks and complete specialist review.
- [x] Publish measurements to token-flow-review, open a draft PR and notify parent of its number.
- [ ] Complete /do review, CodeRabbit, staging/evidence and ready-PR CI gates; merge, reconcile exact main CI, report and clean worktrees.

## Scope

CI budget only. No production node, application, zone, agent protocol or runtime behavior changes. Do not remove or weaken test assertions.

## Measurements and decisions

Sequential same-host runs used `go test -race -count=1 -json ./...`, main 1edf294e03 then baseline 88d1522ed3, with inherited CODEX_HOME unset. Both passed. No heavy dependency installs or test suites ran concurrently. Only Time/Action/Package/Test/Elapsed fields were retained; Output was discarded. Shared compilation cache was not reset, so this is a test-body comparison, not a controlled compiler benchmark.

| Metric                                  | Baseline |     Main |   Delta |
| --------------------------------------- | -------: | -------: | ------: |
| Whole command wall time                 | 464.623s | 472.513s | +7.890s |
| server package                          | 442.953s | 450.892s | +7.939s |
| acp package                             |  80.088s |  80.135s | +0.047s |
| bootstrap package                       |  46.216s |  45.887s | -0.329s |
| persistence package                     |   9.276s |  10.324s | +1.048s |
| Passing test events (includes subtests) |     5224 |     5302 |     +78 |
| Skipped test events                     |       34 |       34 |       0 |

29 added top-level tests summed to 7.200s; sums can overlap and are not wall time. Largest: `TestNodeCredentialPersistenceRespectsRuntimeBoundary` 1.35s; `TestNodeKeyLossKnownInterimStateKeepsManagementAndReportingAvailable` 1.07s; `TestNodeRepairPreservesLegacyWorkspaceCredentialsAcrossRestart` 0.71s; `TestPinnedCallbackKeyMissingOrChangedFailsVisibly` 0.54s; `TestPinnedCallbackKeyRejectsUnsafeExistingFile` 0.45s; `TestCredentialMetadataNonRegularFileIsUnknown` 0.44s. Real heartbeat discrimination takes 0.19s and backoff/cap 0.06s. The new tests do not account for the observed Actions race-step increase from 444s to 606s. Compiler/cache/runner contributions remain unisolated; no minutes-long new wait or justified test-clock change was found. No Go code or assertions changed.

Budget arithmetic uses measured Actions steps rather than equating local and runner times: successful retry 971s total minus 336s reproducibility gives approximately 635s (10m35s) normal test-job time. Observed checkout penalty 223s minus 7s = 216s; 635+216=851s (14m11s), leaving 349s (5m49s) within the unchanged 20m limit. Recent longest build 344s + 30s setup allowance + 223s slow checkout = 597s (9m57s), leaving 303s (5m03s) in its independent 15m deadline. For already-selected VM changes, one additional runner starts and the split adds only checkout/setup, with no extra build variants or repeated test executions. Main pushes, workflow-only edits and the two release scripts intentionally gain VM coverage where previously unselected, adding their race/adapter/build work; release-script selection also enables the existing VM integration job. These are bounded observations and headroom, not a guarantee against arbitrary service stalls or future unmeasured growth.

Published full measurements and decision on token-flow-review, event cb653698-f313-4bf2-bec5-ff47c3817794. Draft PR #3314. Task-only direct-main push was rejected by the required check; carried its plan on the feature branch instead, without bypass.

## Evidence still pending

Ready-PR runs, CodeRabbit and staging video are not yet claimed complete. Current staging-video policy explicitly includes CI/config/tests and has no workflow exemption; shared staging reservation was refused at its three-place user limit. Parent directed queueing only after the five already waiting product changes have cleared. No staging resource or auth session was created for this follow-up.

## Local validation

- 147 tests passed across five focused workflow suites; a final 43-test gate suite also passed after all mutations were restored.
- Five actual mutations each made exactly the intended test fail: missing build command, step error bypass, conditional step, job error bypass and missing aggregate dependency. Restored command/dependency controls passed. These use the actual workflow expressions and real gate shell, rather than a replacement gate.
- Prettier and ESLint passed. `quality:no-secret-readback` scanned 377 files / 72016 lines with zero findings.
- Go1.26.12 was confirmed for the timing runs. Both full race suites passed; no production Go edits require another local run. The ready workflow will execute its unchanged race, real-adapter and clean-build commands independently.
- Test-engineer, constitution/security configuration and task-completion candidate reviews passed. No blocking findings remain; final external gates are recorded separately.
