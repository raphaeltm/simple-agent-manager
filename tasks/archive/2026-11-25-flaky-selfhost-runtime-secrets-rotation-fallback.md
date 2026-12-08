# Flaky: selfhost-runtime-secrets "refreshes the rotation read fallback with the new bundle"

## Problem
`apps/api/tests/unit/selfhost-runtime-secrets.test.ts` > wrapDurableObject > a resident object >
"refreshes the rotation read fallback with the new bundle (Codex P1)" failed once in CI
(run 45691341052, job 139477627441, PR #3012): `expected 'k1' to be 'k2'` at line 560, after two
`settle()` calls. It passed 3/3 locally on the same head, and PR #3012 does not touch this code.

## Context
Found while waiting on CI for PR #3012 (self-host umask + usage-limit label). The test waits a fixed
number of `settle()` ticks for an asynchronous bundle refresh, so a slower CI runner can observe
the old key.

## Acceptance Criteria
- [x] The test waits on the refresh itself (a promise or a deferred the refresh resolves), not a fixed number of ticks
- [x] 50 consecutive local runs pass
- [x] The discrimination check still turns the test red when the refresh is removed

## Root fix and evidence (PR #3068)
Both resident refresh tests awaited two timer ticks while real WebCrypto could still be verifying the reply. A deferred mock-agent response now controls the midpoint; a call-through spy signals the actual fallback registration after the cache is installed. No crypto or product behavior is mocked away. Failure-only paths drain their synchronous mock stream/promise jobs with setImmediate instead of sleeping.

Before: 2/2 affected tests fail with `expected k2, got k1` when signature verification is delayed 20 ms; repeated confirmation also 2/2 fail. After: full file 43/43 passes with the same delay; 50/50 consecutive full-file runs pass (2150 tests).
Discrimination with the final timing model: removing the due-refresh call causes exactly both refresh tests to fail; suppressing the bundle fallback registration causes exactly the fallback test to fail while the rotated-value test passes. Mutations were in-memory Vite transforms in isolated verification processes; no runtime source was committed or changed.
