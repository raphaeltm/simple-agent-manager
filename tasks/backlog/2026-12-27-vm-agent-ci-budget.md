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
- [ ] Measure sequential per-package/per-test Go JSON on main and the pre-3303 baseline; retain only timing metadata, never raw logs or credentials.
- [ ] Identify actual growing tests and any real-time waits; only change test timing if the original discrimination remains proved. No agent behavior changes.
- [ ] Derive explicit job deadlines from measured normal times, observed slow checkout and stated headroom.
- [ ] If a plain move, extract the unchanged reproducibility command into an independently required job with identical path/draft selection.
- [ ] Verify workflow syntax, path selection, aggregate rejection of a failed extracted job, and unchanged reproducibility coverage. Run applicable quality checks and complete specialist review.
- [ ] Publish measurements to token-flow-review, open a draft PR and notify parent of its number.
- [ ] Complete /do review, CodeRabbit, staging/evidence and ready-PR CI gates; merge, reconcile exact main CI, report and clean worktrees.

## Scope
CI budget only. No production node, application, zone, agent protocol or runtime behavior changes. Do not remove or weaken test assertions.
