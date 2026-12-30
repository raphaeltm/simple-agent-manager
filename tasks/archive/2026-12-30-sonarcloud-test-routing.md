# Run SonarCloud regression tests when the gate changes

The workflow simulator on d3f8775d6 selected no test suite for individual
edits to sonarcloud-shipped-mode.test.ts, sonarcloud-verdict-wait.test.ts,
check-sonarcloud-head.ts or sonarcloud-verdict-wait.ts. Validate Deploy
Scripts runs the quality Vitest suite. The SonarCloud job reads a verdict.
Its success path skips the wait clock lookup, yet the summary prints an
unknown start time.

- [x] Reproduce the gap with each path alone in ci-suite-selection.test.ts.
      Keep unrelated quality files out of this filter.
- [x] Select Validate Deploy Scripts for the gate and its tests on ready
      PRs and main pushes. Preserve draft behavior and staging eligibility.
- [x] Exercise the summary through the CLI. Keep the start line for missing
      and failed analysis and omit it on success without changing verdicts.
- [x] Document the trigger in the quality README and verify the instruction
      budget. The proof rules are unchanged.
- [x] Run local checks and specialist reviews. The PR tracks CI and proof
      under rules 02 and 13.

Seven cases failed before the fix. All 11 focused tests passed afterward.
The repository suite passed 33,177 tests with nine skips. One file scan
timed out under concurrent load. The isolated quality suite passed all
1,985 tests with unchanged timeouts. Lint, typecheck, build, instruction
budget and secret readback checks passed. Four local specialists reviewed
the change. The README distinguishes the wait clock from check run timing.
