# Toast timer outlives project-accounts-section test teardown

## Problem

The web `Test` CI job can fail with zero failing tests. Vitest reports one unhandled error,
`ReferenceError: window is not defined`, thrown from `apps/web/src/hooks/useToast.tsx:43`
(`setToasts` inside `dismiss`), called from the auto-dismiss `setTimeout` at
`useToast.tsx:62` after the jsdom environment was torn down. Vitest attributes it to
`apps/web/tests/unit/components/accounts/project-accounts-section.test.tsx`.

## Context

Seen on PR #2614 (run 42775908287, job 129694480424, head `20c54c04`): 402 files and 5,056 tests
passed, `Errors 1 error`, exit 1. The PR made no web changes, so a pending toast timer from that
test file is leaking past teardown.

## Acceptance Criteria

- [x] The toast auto-dismiss timers are cleared on unmount, or the test file uses fake timers and
      drains or clears them before teardown
- [x] A test asserts no toast timer fires after the provider unmounts
- [x] The web unit suite runs without unhandled errors

## Research and preflight (2026-12-08)

Confirmed main CI48072630756 job147506175680: 221 files / 2,880 tests passed,
one uncaught `window is not defined` in useToast dismiss from auto-dismiss after
jsdom teardown. This occurrence was attributed to automation-flows.test.ts,
showing provider cleanup is needed across consumers. #3035 has no coverage here.
ToastProvider already owns a timer Map and cancels individual timers on dismissal,
but has no unmount effect. Provider → success/error → setTimeout → dismiss/setState
is the real trigger; cleanup must cancel all owned callbacks.

Classification: ui-change, business-logic-change. No new UI, API, env, infra or
external contract. Principle X: one provider cleanup effect using existing Map;
context callbacks/value identities remain stable. Default durations unchanged.
Variants: (1) provider lifecycle cleanup (selected: fixes real leak globally,
retains existing interaction/layout); (2) drain fake timers only in accounts test
(rejected: other consumers still leak); (3) suppress state updates after unmount
(rejected: timers retain provider until they fire). No layout redesign needed.
Effect trace: empty-deps cleanup captures existing Map; adding/dismissing toasts
changes toasts state but does not re-run cleanup or context consumers' effects.

## Implementation checklist

- [x] Reproduce pending auto-dismiss timers after real provider unmount with fake time.
- [x] Cancel and clear all owned timer handles on unmount.
- [x] Preserve default/error/custom/no-auto-dismiss and manual dismissal behavior.
- [x] Prove final regressions fail before and pass after; record repetition counts.
- [x] Local mobile/desktop screenshots and behavior audit, specialist review.
- [x] Quality checks and completion validation, then archive this backlog record.
- [ ] Ready PR CI, CodeRabbit, green staging deploy and real toast auto-dismiss check.
- [ ] Merge, verify affected main jobs and resulting production deployment.


## Implementation evidence

Final13-test file against original provider via isolated Vite transform (no working
source changes): **10/10 runs failed exactly2 unmount regressions**,20failed /
110 passing controls. Final provider: **50/50 isolated runs,650/650 tests passed**.
Independent test-engineer13/13 passed. Timer-only cleanup independently failed
one new child-mount-effect StrictMode regression while12 controls passed; cleanup
now drops notifications whose timers were canceled to avoid ghost toasts after
StrictMode effect replay. Error6000/custom500/zero/manual/default timing controls
pass with fake time and explicit intermediate assertions.

UI markup/styles unchanged. Audit discovered pre-existing clipping/stack bounds;
explicitly deferred with evidence to
`tasks/backlog/2026-12-08-toast-long-content-viewport-bounds.md` following coordinator
scope clarification836b969a. Final audit checks lifecycle and visual equivalence,
not a claim that the baseline layout defects are fixed.

Staging2 reservation accepted via48086943298; position6, estimated turn
15:49:48Z-15:59:48Z (queue may move). No deploy until our turn.

Final local acceptance: full web suite442/442 files,5644/5644 tests passed, zero
unhandled errors (133.93s). Root lint23/23, typecheck38/38, build19/19 passed.
UI specialist reviewed28 screenshots (7scenarios ×2viewports ×2themes), all
geometry exactly equal to baseline. Real-browser auto-dismiss, keyboard dismissal,
unmount/remount and StrictMode child-effect replay passed. Durable mobile/desktop
Library files01M9B2WGCNEW1JNFD9BHVN9A3B /01M9B2WEQMKACEFHTCFHQ1X1H9.
PR https://github.com/raphaeltm/simple-agent-manager/pull/3072; staging, ready CI,
merge and release follow-through remain tracked in PR and local /do state.

Task-completion-validator final local PASS (checksA-F); archival records completed
local acceptance only. Operational release steps above remain explicitly pending.
