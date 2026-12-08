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
- [ ] Record before/after reproduction counts for secrets, VM, MX.
- [ ] Replace API fixed timer waits with completion synchronization; prove refresh/fallback discrimination.
- [ ] Order admitted VM duplicate test; ensure cleanup releases blocked provisioning on failure; 1000 repeats.
- [ ] Give MX harness one shutdown owner and join it; race/count=50 verification.
- [ ] Local specialist and task-completion review; archive both requested backlog records.
- [ ] PR, CI, CodeRabbit request, merge, confirm affected main jobs green and production deployment.
- [ ] Add PR notes to both ideas; complete only after merge and green main CI.

## Validation
Counts and results will be added here and in the PR as completed. Test-only changes are explicitly exempted from staging by the task brief.
