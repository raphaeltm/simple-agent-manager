# Flaky web test: step-up prompt closed without retrying

## Problem

`apps/web/tests/unit/components/auth-provider-two-factor.test.tsx`, case "useStepUp > rejects
with StepUpCancelledError when the prompt is closed, without retrying", timed out once in CI
(`findByText`, about one second) and passed when the job was run again on the same commit.

## Context

Seen on 2026-12-25 in the `Test web (1/2)` job of PR #3261, which did not touch the file. A
failure like this on `main` blocks that day's release until someone reruns it.

## Acceptance criteria

- [ ] Reproduce under load (for example the full web suite with the worker count CI uses).
- [ ] Make the test wait on the condition it needs instead of the default one-second timeout,
      or fix the ordering it depends on (rule 62: control the midpoint).
- [ ] 50 consecutive passes of the file under the CI configuration.
