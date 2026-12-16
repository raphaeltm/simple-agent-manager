# Fix the four main CI flakes blocking production — PR #3140

Test/CI-only reliability work; no public contract changes. Use existing SAM-isolated output branch; preserve unrelated config change. Staging only for product fixes, per task.

- [x] Hosted git early 413 races Undici streaming writes: control ordering, exact 413, cap discrimination.
- [x] Node feature npm fixture: reproduce, pin verified fixture inputs, real installer assertions.
- [x] Idle coalescing deadline can cover first batch in same millisecond: explicit fixture precondition and controlled clock; discrimination.
- [x] Deploy script 5s failures: measure contention for mode/path release rotation, compiler-floor rotation, release tag without identity, zero release-notes cap; bound concurrency or measured budget.
- [x] Inspected the other three fixtures; split their independent contracts into `2026-12-15-flaky-test-ordering-followups.md` for a second PR.
- [x] Repeated suites under load and discrimination:10/10 full suites each (41/12/91tests), Node10/10;50extra focused upload/alarm cases. All intended mutations red, restored suites green.
- [x] Local specialist/task-completion reviews, npm backlog archive, draft PR and notes on all three ideas.
- [ ] Ready-PR full CI and CodeRabbit review gate.
- [ ] Merge; ideas complete after merge; main CI/production deploy confirmation; coordinator report.

Evidence: main CI runs 49488184552 and 49495377033 attempt 1; logs only in .tmp/.

## Root causes and evidence

- Hosted upload: server cancels after 16MiB; four further eager client chunks race its413 with EPIPE. Final test stops at17MiB and holdsEOF until response, proving refusal without waitingforEOF.
- Alarm: seeded `now+timeout` may cover firstbatch when same-millisecond, so firstextension moves tosteady1. Seed deliberatelyone-milliseconduncovered; freezeDate beforefixture and advanceboundary explicitly.
- npm: CLI0.80.2 starts a defaultlogin-shell envprobe that can outlive `up`; sourcingNVM removes/recreates `current`. Actual100NVMswitches/150npmprobes produced14failures,5 exactCI MODULE_NOT_FOUND. Barrier onrealrm proves npm failswhilecurrentabsent and recoversafterln. `userEnvProbe:none` removesunusedwriter; pinnedbase/feature/Node/NVM isolateupstreaminputs. Realinstaller/root/vscode assertions retained.
- Scripts: wrong5s unitbudget for processintegrations. MainCI measured5.697/7.063/8.548/13.375s; scoped30s budget gives >2x observedmax, ordinaryunit5s untouched. LocalsingleCPUplus3contenders91/91; no assertion changes.

Validation details and final counts live in PR #3140. Raw logs remain local-only under .tmp/.

Local validation: lint23/23 tasks; typecheck38/38; build19/19; quality1695/1695; format ratchet passed. Root pnpm test still completing API at archive preparation. No product code changed; staging explicitly exempted by task. Release gates remain tracked in PR #3140 and .do-state.md; this archive records implementation validation, not task completion.
