# CI ordering followups after the main blockers

The four main failures from 2026-12-15 are handled first in PR #3140. These independent fixture contracts need their own controlled reproductions and validation in a second PR.

- [x] `deployment_lifecycle_test.go`: replace the 50ms HTTP-start assumption with a barrier-controlled cancellation boundary while retaining bounded reconciliation coverage. SAM idea 01M9BPEQJR89KX23WH2JHH4P9M.
- [x] `node-lifecycle-do.test.ts`: capture/drain owned waitUntil work and suppress owned automatic alarms; preserve tests that prove alarm returns before deferred deletion. SAM idea 01M9C5KRZ7XMHFSMKB3TQ80SKV.
- [x] `project-data-ensure-request-context.test.ts`: prove why attempt map disappears, retain separate request lifetimes and independent fixture timeout. Existing backlog 2026-12-08-request-context-integration-missing-attempt-flake.md.
- [ ] Each change needs discrimination mutations and repeated suites under load, local specialist review, PR/CI/CodeRabbit gates, and main CI/deploy confirmation after merge.
- [ ] Link PR to both SAM ideas, then complete each only after merge; archive the request-context backlog only when fixed.

Do not change product behavior or weaken assertions to make a fixture green. A product defect requires either product fix with staging or a report to the coordinator.

## Research and preflight

Test/CI-only; no production interfaces, algorithms, binding or configuration change. Read all3tracked sources, nearest app/package instructions and rule62 before implementation. Staging exception from parent task applies only while product code stays unchanged.

- Go:50ms could expire before HTTP starts (CI0.27s, zero calls). Cancel the real parent request only after handler-entry barrier. A separate transport-boundary test asserts configured deadline propagation without waiting on a wall-clock timeout. Initial transport probe failed because an empty callback token skips interpolation fetch; set an explicit fixture token so the control is live. Both final tests pass100times each before stress/mutation.
- NodeLifecycle: alarm schedules external deletion into waitUntil, so awaiting it only establishes scheduling. Capture/drain owned continuations at manual observation boundaries; preserve explicit non-blocking alarm tests. Cancel owned native alarms before mock restoration and pause owned immediate alarms in the retirement/sleep fixtures. First full86/86pass, repeat batch running.
- Request context: unstable_dev watches inputs. Controlled source rebuild, confirmed by a generation endpoint, between abandon/release reproduces exact404 `missing attempt`. The SDK test harness disables watching and preserves separate real workerd requests. Keep the fixture's independent1s deadline and assert status/body at each boundary. First focusedpass;30fresh-runtime repeat batch running. Exact historical file-change producer was not logged; do not claim one was identified.

## Remaining validation

- [ ] Controlled mutations for missing-engine discovery/cancellation, configured budget, NodeLifecycle completion, ended-request initialization.
- [ ] Repeated affected suites under concurrent local load; record completed passes and totals.
- [ ] Specialist/task-completion reviews and archive fixed request-context backlog.
- [ ] Draft→ready PR, fullCI, CodeRabbit; merge after PR3140; mainCI/production verification; ideas complete only after merge.
