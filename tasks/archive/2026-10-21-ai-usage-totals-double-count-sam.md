# AI usage totals count every SAM assistant request twice

## Problem

`GET /api/usage/ai` (`apps/api/src/routes/usage.ts`) adds two sources: AI Gateway logs filtered
by `metadata.userId`, and the local provider meters from `getProviderUsage`. The private SAM
assistant (`operator/model.ts:recordOperatorStepUsage`) goes through AI Gateway with
`metadata.userId` and also records each step with `incrementProviderUsage`. Every SAM request is
therefore in both sources, and the endpoint's totals count it twice.

## Context

Found during staging verification of the /sam live-streaming PR, 2026-10-21. For the staging smoke
user, `GET /api/usage/ai?period=7d` returned `totalRequests: 232` while `byModel` showed 116 Gemma
requests: exactly double. One GLM 5.3 Flash turn added 2 gateway requests and 2 local-meter
requests (+4). The local meters were designed for direct passthrough requests that bypass AI
Gateway (see the route's doc comment). This predates the streaming PR: the operator's step
accounting already called `incrementProviderUsage` on `main`.

## Acceptance Criteria

- [x] A request that reaches AI Gateway is counted once in `totalRequests`, `totalInputTokens`,
      `totalOutputTokens` and `totalCostUsd`.
- [x] The SAM daily token budget (`incrementTokenUsage`) and per-user cost caps still count SAM
      usage, since they read the local counters.
- [x] A route test seeds one gateway log and one local-meter entry for the same SAM request and
      asserts single counting. A control asserts that a direct-passthrough meter with no gateway log
      still counts.

## Research and implementation plan (2026-12-15)

- Billable entity: one upstream model request, not one accounting write. Gateway logs and local
  provider rows represent overlapping requests, while direct passthrough must remain additive.
- `recordOperatorStepUsage` writes daily tokens and cost-cap estimate buckets via
  `incrementTokenUsage`; gateway provider display meters carry zero cost and no model/day rows.
- Proxy `incrementExtractedUsage` is the other provider-meter writer and can also mirror Gateway
  traffic. Both writers now supply explicit `gatewayRouted` provenance.
- `getProviderUsage` feeds the usage endpoint and local monthly cost caps; its full totals remain
  intact. Only the Gateway branch of the display endpoint subtracts mirrored counters.
- `admin-usage.ts` on current main is compute-only; avoid interfering with open PR #3116.
- Web `lib/api/usage.ts` → usage components renders the endpoint response without adding sources.
- Existing provider aggregates have no request ID or routing source. Provider name/id, zero cost,
  or coincident tokens cannot distinguish direct calls. Old unclassified totals are preserved;
  historical totals can remain inflated. This limitation was reported to the coordinator.
- Additive SQLite columns only; no table recreation. New installations and existing objects use
  the same idempotent constructor. No new remote I/O per read; one local UPDATE per Gateway
  provider accounting write within the existing synchronous transaction.

## Implementation checklist

- [x] Inventory Gateway/local readers and writers, budgets, admin usage, and UI.
- [x] Persist explicit mirrored request/token/cost subsets in SQLite and KV fallback.
- [x] Subtract only mirrored subsets in the real usage endpoint, preserving direct usage.
- [x] Cover real endpoint, same-provider direct control, real SAM writer and budget snapshots.
- [x] Verify additive schema upgrade and red/green discrimination; full quality checks passed.
- [x] Document usage semantics and the unrecoverable historical ambiguity.
- [x] Complete local specialist and task-completion review (all PASS / ADDRESSED).
- [ ] Real staging SAM turn: endpoint + UI count once; budgets advance.
- [x] Archive task in PR.
- Release gates (CI/CodeRabbit, staging, merge, production smoke) are recorded in the PR body.

## Preflight

Classes: cross-component-change, business-logic-change, docs-sync-change. No external API contract
change or new dependency. Principles II/III/VI/X/XI checked: explicit source, additive storage,
no guessed historical correction, no new configuration/magic limits. Existing rule 44's union-reader
and rule 62's real-trigger regressions apply; tests run through endpoint and actual accounting.

## Post-mortem

What broke: provider accounting mirrors were summed with Gateway logs, doubling request/token totals.
Root cause: the SAM operator reused direct-passthrough provider meters without routing provenance.
Class: union of overlapping accounting representations without source discrimination.
Why missed: route tests mocked provider usage independently of SAM step accounting.
Process fix: the route regression combines the real SAM step writer and SQL counter with the endpoint;
source-specific regression controls follow existing rules 44 and 62 rather than adding standing rules.

## Validation evidence

- 76/76 tests across initial endpoint/budget/backstop/model suites; expanded regression 11/11.
- Display subtraction removed: 5 dedup cases red, 5 controls green; restored green.
- Proxy provenance removed separately: real proxy writer test red; restored green.
- Gateway model-row guard removed separately: SQLite mirror breakdown red; restored green.
- Existing provider table upgrade + repeated constructor preserves all old aggregate values.
- Full root lint: 23/23 tasks; typecheck: 38/38 tasks. Full root tests: 30,431 passing, 9 skipped; build: 19/19 tasks passed.
- Local cloudflare-specialist/test-engineer review ADDRESSED (extra proxy/model coverage added).
- Local task-completion/doc-sync/constitution review PASS for implementation; release evidence follows.
- PR: https://github.com/raphaeltm/simple-agent-manager/pull/3137

CI AST check uses explicit static ALTER statements; 11 regression tests pass after that adjustment.
