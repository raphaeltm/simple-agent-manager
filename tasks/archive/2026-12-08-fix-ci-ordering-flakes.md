# Fix CI ordering flakes

## Problem and scope

Runtime-secrets refresh assertions and Go workspace/MX lifecycle tests intermittently block main/PR CI and production deployment.

## Preflight and research

- Test-only scope intended; no interface or public documentation changes expected. Principles X (small complete solution) and test ordering rule 62 apply.
- PR #3035 already replaces the reverse-tunnel-placement transport graph fixture with limits.ts through a bridge. Skip that overlapping change; record its ownership on idea 01M8ABZTX1RGJ9EQKE26J3VKYX.
- API resident tests wait two timer ticks while signature verification runs asynchronously. Await an observable completion boundary after cache/fallback registration instead.
- VM duplicate test starts both requests before admission, then waits for both before releasing provisioning: circular wait if one queues behind the provisioning lock. Test admitted duplicate behavior with an explicit bootstrap-start barrier; no product semantic change needed.
- MX harness cleanup signals serveUntil and independently calls server.Close, racing its Shutdown on go-smtp's non-idempotent done channel. Inspect and remove competing test shutdown ownership; join completion.

## Checklist

- [x] Inspect #3035 and exclude overlapping reverse-tunnel work.
- [x] Record before/after reproduction counts for secrets, VM, MX.
- [x] Replace API fixed timer waits with completion synchronization; prove refresh/fallback discrimination.
- [x] Order admitted VM duplicate test; ensure cleanup releases blocked provisioning on failure; 1000 repeats.
- [x] Give MX harness one shutdown owner and join it; race/count=50 verification.
- [x] Local specialist and task-completion review; archive both requested backlog records.
- [x] PR, CI, CodeRabbit request, merge, confirm affected main jobs green and production deployment.
- [x] Add PR notes to both ideas; complete only after merge and green main CI.

## Validation

Counts and results will be added here and in the PR as completed. Test-only changes are explicitly exempted from staging by the task brief.

## Validation and local review

- Before secrets: 2/2 fail with20ms signature verification delay, confirmed in a second run. After:43/43 with identical delay; 50/50 full-file repeats pass (2150 tests). Final timing discrimination: delete due refresh→both fail; suppress fallback install→only fallback fails.
- Before VM:579 pass, iteration580 deadlocks. After:1000/1000,79.547s; race controls100 (300 test invocations),37.172s; all create tests race,2.374s; independent race20 passes.
- Before MX: full suite race/count50 panics after933 passing tests. After final harness:50 full-suite race iterations,2000/2000 tests,48.707s. New zero-client concurrent-stop test: independent race100/100 pass.
- Lint23 tasks, typecheck38 tasks, build19 tasks all pass. Existing UI lint warnings and www baseline diagnostics remain unchanged. Changed API test direct ESLint passes.
- test-engineer PASS. go-specialist ADDRESSED: first-Accept listener barrier prevents shutdown before listener registration; re-review PASS. Separate medium pre-existing grace fallback defect tracked in tasks/backlog/2026-12-08-sam-mx-shutdown-grace-force-close.md.
- PR https://github.com/raphaeltm/simple-agent-manager/pull/3068. Staging omitted by explicit task exemption for test-only changes. Both idea PR notes posted; reverse-tunnel stays open under #3035.
- Operational release items (CI/CodeRabbit/merge/next main/deploy/idea completion) remain pending and must be completed after candidate validation.

Task-completion-validator: PASS (A/B/C/F, D/E N/A), confirmed final counts and implementation before backlog archival. Operational release steps remain pending.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3068 merged on 2026-12-08 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 2 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3068's description and comments, not re-run here.
