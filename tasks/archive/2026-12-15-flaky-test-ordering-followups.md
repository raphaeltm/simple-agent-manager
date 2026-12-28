# CI ordering followups after the main blockers

The four main failures from 2026-12-15 are handled first in PR #3140. These independent fixture contracts need their own controlled reproductions and validation in a second PR.

- [x] `deployment_lifecycle_test.go`: replace the 50ms HTTP-start assumption with a barrier-controlled cancellation boundary while retaining bounded reconciliation coverage. SAM idea 01M9BPEQJR89KX23WH2JHH4P9M.
- [x] `node-lifecycle-do.test.ts`: capture/drain owned waitUntil work and suppress owned automatic alarms; preserve tests that prove alarm returns before deferred deletion. SAM idea 01M9C5KRZ7XMHFSMKB3TQ80SKV.
- [x] `project-data-ensure-request-context.test.ts`: prove why attempt map disappears, retain separate request lifetimes and independent fixture timeout. Existing backlog 2026-12-08-request-context-integration-missing-attempt-flake.md.
- [ ] Local discrimination mutations, repeated suites under load and specialist reviews complete; PR/CI/CodeRabbit and postmerge main CI/deploy remain pending workflow gates.
- [ ] Link PR to both SAM ideas, then complete each only after merge; archive the request-context backlog only when fixed.

Do not change product behavior or weaken assertions to make a fixture green. A product defect requires either product fix with staging or a report to the coordinator.

## Research and preflight

Test/CI-only; no production interfaces, algorithms, binding or configuration change. Read all3tracked sources, nearest app/package instructions and rule62 before implementation. Staging exception from parent task applies only while product code stays unchanged.

- Go:50ms could expire before HTTP starts (CI0.27s, zero calls). Cancel the real parent request only after handler-entry barrier. A separate transport-boundary test asserts configured deadline propagation without waiting on a wall-clock timeout. Initial transport probe failed because an empty callback token skips interpolation fetch; set an explicit fixture token so the control is live. Both final tests pass100times each before stress/mutation.
- NodeLifecycle: alarm schedules external deletion into waitUntil, so awaiting it only establishes scheduling. Capture/drain owned continuations at manual observation boundaries; preserve explicit non-blocking alarm tests. Cancel owned native alarms before mock restoration and pause owned immediate alarms in the retirement/sleep fixtures. Initial10/10 full suites (860 tests); final reviewed10/10 (870 tests) pass.
- Request context: unstable_dev watches inputs. Controlled source rebuild, confirmed by a generation endpoint, between abandon/release reproduces exact404 `missing attempt`. The SDK test harness disables watching and preserves separate real workerd requests. Keep the fixture's independent1s deadline and assert status/body at each boundary. 60/60 fresh-runtime repetitions pass in two concurrent load batches. Exact historical file-change producer was not logged; do not claim one was identified.

## Remaining validation

- [x] Controlled mutations for missing-engine discovery/cancellation, configured budget, NodeLifecycle completion, ended-request initialization.
- [x] Repeated affected suites under concurrent local load; final counts below.
- [x] Specialist/task-completion reviews passed for all four fixes; fixed request-context backlog archived.
- [ ] Draft→ready PR, fullCI, CodeRabbit; merge after PR3140; mainCI/production verification; ideas complete only after merge.

## Additional main blocker identified by coordinator

- [x] Fix unhandled Git fixture stdin EPIPE in `tests/support/repo-browse-memory/runtime.ts`, observed mainCI49505221630(commitb625aed), Testapi2/3 job152407762209. All6763tests passed, but unhandled stream error failed the process. Own stdin error and child termination, retain detection of real Git/transport failures, add discriminating regression and loaded repeats. Controlled stdin-close readiness barrier reproduces EPIPE with empty and nonempty bodies despite valid output/exit0. The historical CGI request was not logged; do not attribute it to the last-test label.

## Final local evidence

- NodeLifecycle: final10/10 full suites,870 tests, concurrent with Go race checks and builds. Removing drain fails the held-fetch midpoint (`finished:true`); awaiting VM deletion on the alarm path fails its prompt-return guard; restored3/3 focused controls pass.
- Go:200 initial targeted passes plus100 under-race, and the full server suite passes97.977s with ambient state-root overrides removed only from the child process. Both discovery-context/configured-timeout mutations fail as intended and are restored. An initial ambient-state contamination failure is separately tracked in `tasks/backlog/2026-12-27-snapshot-tests-depend-on-codex-home.md`.
- Request context:30/30 fresh runtimes with NodeLifecycle load, plus another30/30 with CGI/load validation. Premature memoization mutation fails ensureCalls1vs2; restoration passes. Controlled input rebuild reproduces exact missingattempt404; the historical input writer was not logged.
- CGI: explicit empty-stdin/no-pipe ownership, awaited nonempty writable errors, stdout/stderr drain and process close.5 real-child controls pass; each emptypipe/writeerrorignore/exitignore mutation fails exactly its intended case (other4pass), restored5/5. Integrated20/20 firstpass, final10/10 loaded full suites (200 tests) pass. Valid CGI output and exit0 do not excuse POST EPIPE. Scalar error context identifies any future request failure.
- Reviewer findings addressed: concurrent cancellation observation drains; three nonblocking cases retain forwarded native waitUntil and join after release. Caller Boolean polling avoids cross-DO I/O context transfer. No final product code changes; test/CI-only staging exception applies.

## Review and remaining workflow

Test-engineer and Cloudflare re-review PASS after ownership findings addressed. Go-specialist PASS; task-completion review PASS for all four fixes including final CGI10/10. Local lint, build/typecheck, file-size and format checks pass. Root full test passed41/41 tasks (API19233passed,8existing skips); full ready CI, CodeRabbit request/outcome, idea completion after merge, and postmerge main CI/actual production deployment remain pending workflow gates. No product code or standing guidance changed.

The final helper correction starts its return wait only after fetch entry and observes completion rejection immediately while preserving the original finally-await rethrow. An attempted per-test `--repeats` run reused fixture rows and failed on later iterations; it is excluded from passing counts. Final fresh-process focused runs cover all helper callers and completion controls under concurrent load (at least2passes per group before ready;10 per group required before merge). No assertions or test deadlines were weakened.
