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
- [x] Sync the quality and staging guides and verify the instruction budget.
- [ ] Run local checks and specialist reviews. Record CI and selected proof
      in the PR as required by rules 02 and 13.
