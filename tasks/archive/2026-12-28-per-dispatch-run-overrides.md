# Per-dispatch run overrides prototype

Initial delivery was a draft prototype. Readiness and merge are now authorized after all validation gates pass. Live staging proof and its reviewed Library video remain required before readiness; no manual production deployment.

## Problem and research

Agents can select profiles but cannot independently choose model, effort or an account.
Existing browser starts already use `resolveTaskAgentOverrides` and
`validateRunAgentConfiguration`; `tasks.agent_configuration_id` feeds the CC run tier,
boot attribution and refresh. Reuse these implementations. Compute credential attribution
is distinct from the launching user who owns agent accounts.

## Preflight

Classes: business-logic-change, cross-component-change, public-surface-change,
security-sensitive-change, docs-sync-change. No external API or new dependencies.
Read rules 11, 28, 41, 51, 63 and relevant retained incident lessons. Verification depth:
transition table and real SQL behavioral tests; existing refresh CAS remains unchanged,
no new concurrent claim/rotation protocol. Reassess if introducing one.

| Event                                                    | Guard / expected result                                                        |
| -------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Dispatch explicit run fields                             | Explicit > skill > profile > project; validate before insert                   |
| Dispatch own compatible active account                   | Store configuration id; boot records exact reference                           |
| Dispatch missing/foreign/inactive/wrong-provider account | Refuse before effects; no fallback                                             |
| Dispatch child without account                           | Resolve child's profile/project/user; no parent account inheritance            |
| Retry same task                                          | Preserve account unless explicitly replaced; revalidate                        |
| Sleep/wake                                               | Preserve account and settings through recovery; refresh exact seeded reference |
| Discovery                                                | Only launching user's account metadata and usage, no secret-bearing references |

## Implementation checklist

- [x] Shared validated run-settings resolver and dispatch schema, including prompt addition
- [x] MCP VM and Instant dispatch use shared settings and validated account before effects
- [x] SAM dispatch and retry support overrides or explicitly refuse unsupported settings
- [x] Scheduled starts support overrides or explicitly refuse unsupported fields with reason
- [x] Account discovery with provider/kind/usage/profile attachments
- [x] Actual run settings/account and override provenance visible in task reads
- [x] Preserve settings/account on retry and sleep/wake; no new child account inheritance
- [x] Real SQL attack/control tests and surgical guard discrimination
- [x] Dispatch entry-point tests assert started-session inputs
- [x] Real boot → stored reference → refresh test on SQL
- [x] Tool descriptions, API reference and public docs in same PR
- [x] Local quality checks and specialist review
- [ ] Staging dispatch with model/effort/account different from profile, stored-data proof and annotated MP4
- [x] PR lists done/not done and deferred scope; coordinator receives progress and final proof

## Security and prototype boundaries

No overrides for GitHub access/policies, tool scopes, ownership, secrets, or parent authority.
Permission mode remains excluded pending owner decision. maxTurns is explicitly refused:
the existing runtime does not enforce the profile field. Model entitlement for subscription
accounts cannot always be known before provider execution; document this limitation.

## Evidence

Draft PR #3350 is open. Focused dispatch and Codex suites: 93 tests passed. Real VM dispatch → sleep/wake reactivation → recovery runner → real agent-key attribution → exact-account refresh is covered. Task reads reject newer secondary/other-task/malformed runtime rows; preboot rows come from the real session-row writer.

Surgical guard checks removed each ownership/activity/agent/profile/provider guard in turn and reproduced an attack-test failure while a separate owner control still passed. The SQL-owner test inspects actual SQLite results, independently of the post-query owner guard. The seed-race mutation reintroduced a second selection: validation chose the requested account, a binding changed to another agent, then selection fell through to the profile account. The test failed on that wrong seeded reference. The fix carries one validated snapshot's credential and reference together; refresh uses the recorded reference and existing unchanged CAS. These finite orderings are enumerable; no new claim/rotation protocol or fairness assumption was introduced, so no additional TLC model was needed. Original null settings also remain unchanged on retry and degraded wake after profile edits.

Initial reviews found and corrected the binding race, misleading preboot attribution, degraded agent-type fallback, malformed Codex auth JSON and null retention. All local specialist reviews passed or have addressed findings; the test reviewer independently reran 93 focused tests. The eight repaired regression suites passed 476 tests. Full root lint (22 tasks), typecheck (36), build (18), tests (39) and final-head CI passed. The combined-head API suite passed 1,292 files and 20,640 tests, with 4 files and 8 tests skipped. Legacy positional mocks were updated to derive schema columns, and obsolete skill source-layout assertions were replaced with real dispatch/retry SQL tests. Those tests caught and fixed MCP retry dropping the original skill hint; the fixture now uses a skill name distinct from its id. Staging reserved; local workflow state holds queue/wake data.

Prototype limits: VM-only retry explicitly refuses Instant, scheduled starts explicitly reject per-run fields, permission mode is excluded as security-related, and max-turn/timeout enforcement is not implemented. Existing dispatch/boot request I/O already exceeds rule 60; measured D1 counts are 17/22 plain/named dispatch, 16/18 plain/named agent-key, and 5 for account discovery. Additional live DO/repository calls are outside these SQLite measurements (at least four VM dispatch session/message/start/activity boundaries, plus optional title and repository access work). These deferred runtime and query-budget improvements are tracked in follow-up idea `01MAZXYFPH6P3QVA7YTTQ18C6J`; security and correctness gates remain mandatory.

### Main integration before staging (2026-12-29)

Merged current main `32ac6138e377c6175607bad2f1f3d2aff34ac998` before the first deployment. Read-only staging ledgers confirm this prototype migration has never been applied on either installation; renamed it from `0286_task_dispatch_run_settings.sql` to `0287_task_dispatch_run_settings.sql` to avoid main's existing prefix. Migration ordering and safety checks pass.

Resolved the overlapping required-OS/resource-plan work by retaining both the shared run-settings resolver and main's resource layers, persisted reservation plan and retry provenance. The existing real-SQL retry cases now assert account/model/effort plus the saved Linux requirement through both MCP and SAM starts. Seven affected suites passed 87 tests; the enhanced override suite passed 43 tests. The enhanced suite was independently rerun by the test reviewer with 43 tests passing. All combined-head local checks and full CI run `52441167321` passed.

### Live validation status

Implementation and pre-staging validation are complete. Live staging dispatch, foreign-account refusal, stored model/effort/account readback, cleanup and reviewed Library MP4 remain explicit PR gates; none are claimed complete here. The PR validation/evidence sections record their final results before readiness or merge. Staging observability noise already had four repeated-error groups before this branch was deployed; baseline counts and comparison are tracked in existing signal-quality idea `01M2CKPP1MJ2RRR7ZV39QN93SH`.
