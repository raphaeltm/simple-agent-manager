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
- [x] Independent security/workflow specialist and task-completion review complete; every actual finding addressed.
- [x] Request CodeRabbit once at materially ready state and record outcome.
- [x] Current full CI and actual hosted CodSpeed simulation workflow pass on reviewed head.
- [x] Confirm applicable runtime/staging/visual gates with local reviewers; no application behavior changed.
- [x] Fresh ownership/reviews/checks/release sequencing reconciled before normal merge; production decisions remain with migration owner.
- [x] Observe actual post-merge outcomes and clean up worktree.

## Verification evidence

2026-12-09: `pnpm install --frozen-lockfile` PASS. `pnpm --filter @simple-agent-manager/shared exec vitest bench --run` PASS: one benchmark file, five benchmarks in compose-parser/model-catalog groups. `pnpm quality:no-secret-readback` PASS: 356 files, 70133 lines, zero findings/legacy reads/invalid markers. `git diff --check` and Prettier workflow check PASS.

## Coordination

PR3078 is merged at main `d4ce01d556783acb17c8b02d4d27b3ff25b907d8`, but automatic production 48294751516 failed on an Ubuntu package-index size mismatch. Manual production retry/release decision is routed through existing migration owner. This task may perform bounded non-runtime engineering; no concurrent runtime merge/deploy or new unattended authority.

## Completed candidate verification

Independent local security review PASS at02897467 (action source unchanged in25c); task-completion review PASS at25c23fccf98a08f296750189aab9544a6a21aad3. No findings. Both confirm application staging/VM/UI checks inapplicable to this benchmark-only pin; actual hosted integration is required.

Actual hosted CodSpeed48299607863 SUCCESS on25c: actionca909, installer hash verification for5.8.1, five nonempty simulation benchmarks, performance-data upload and action/post completion. FullCI48299596495 attempt2 SUCCESS/all29checks PASS or applicable SKIP. Attempt1 failed only initial PR-body evidence (missing preflight markers/reviewer pending), corrected and both validators locally PASS before exactly one failed-only rerun. Codex25c zero findings, SonarPASS. One CodeRabbit label request12:14 triggered48299610143 startup_failure; later actual Botuser skip. Best effort ended immediately, no retrigger/waiver.

This final task-record-only commit does not change benchmark inputs; fresh final-head CI remains required before merge. The separate migration owner has taken responsibility for3078 automatic deployment recovery and says the remaining batch can proceed under normal gates. This task will make no manual production deployment or retry; a newer main automatic run, if triggered, supersedes the older failed tip. Coordinate one release actor and observe exact deployed-commit evidence. No deployment-policy change or new authority.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3079 merged on 2026-12-09 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 3 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3079's description and comments, not re-run here.
