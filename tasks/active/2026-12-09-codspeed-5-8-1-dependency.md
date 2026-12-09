# Verify original CodSpeed action 5.8.1 dependency PR

## Scope and research

Original PR: https://github.com/raphaeltm/simple-agent-manager/pull/3079
Original commit: `dc787658dd15a356a23e460001eef91dd20ccbde`.
Preserve its branch/history; this is a benchmark workflow pin update only.

Official documentation: https://github.com/CodSpeedHQ/action/releases/tag/v5.8.1
Official source comparison: https://github.com/CodSpeedHQ/action/compare/b1f28b5eccf7cb5bfe6a2a89cb3053eb67f1150c...ca909ca8b60401c041f627a1d9117aa90dce9524

Upstream adds bounded installer download retries, retains release installer hash validation, and defaults the runner to 5.8.1 (download retries and FIFO cleanup). SAM retains simulation mode, benchmark command, permissions, OIDC, Node and pnpm versions. Current main merged normally to preserve the preceding setup-node update; effective code diff is one immutable CodSpeed pin.

## Acceptance criteria and checklist

- [x] Reconcile complete GitHub feedback, all association pages and exact active owners; associate original.
- [x] Inspect official release/source changes and preserve narrow scope/history.
- [x] Frozen dependency installation succeeds.
- [x] Existing exact benchmark command succeeds locally (five benchmarks, Vitest 4.1.5/plugin 6.1.0). Local timings are not hosted simulation measurements.
- [x] No-secret-readback scan, whitespace and workflow formatting pass.
- [ ] Independent security/workflow specialist and task-completion review complete; every actual finding addressed.
- [ ] Request CodeRabbit once at materially ready state and record outcome.
- [ ] Current full CI and actual hosted CodSpeed simulation workflow pass on reviewed head.
- [ ] Confirm applicable runtime/staging/visual gates with local reviewers; no application behavior changed.
- [ ] Fresh ownership/reviews/checks/release sequencing reconciled before normal merge; production decisions remain with migration owner.
- [ ] Observe actual post-merge outcomes and clean up worktree.

## Verification evidence

2026-12-09: `pnpm install --frozen-lockfile` PASS. `pnpm --filter @simple-agent-manager/shared exec vitest bench --run` PASS: one benchmark file, five benchmarks in compose-parser/model-catalog groups. `pnpm quality:no-secret-readback` PASS: 356 files, 70133 lines, zero findings/legacy reads/invalid markers. `git diff --check` and Prettier workflow check PASS.

## Coordination

PR3078 is merged at main `d4ce01d556783acb17c8b02d4d27b3ff25b907d8`, but automatic production 48294751516 failed on an Ubuntu package-index size mismatch. Manual production retry/release decision is routed through existing migration owner. This task may perform bounded non-runtime engineering; no concurrent runtime merge/deploy or new unattended authority.
