# Store environment reports through canonical observability

## Problem and evidence

`handleReportEnvironmentIssue` (`apps/api/src/routes/mcp/workspace-tools-direct.ts`)
inserts into `errors`. Applying every shipped observability migration to SQLite leaves
`platform_errors`, with no `errors` table; the handler's INSERT fails before storage.
Reproduced locally on 2026-12-29. This is separate from restore and notification, so it
is tracked rather than included in that repair.

The historical production report failure lacks a retained diagnostic; this reproduction
identifies an unconditional code/schema mismatch, not a recovered historical log.

## Acceptance

- [x] Execute with `/do`; use the existing observability persistence helper and valid
      source/level mapping, preserving severity and verified session/workspace/task attribution.
- [x] Keep bounded, sanitized diagnostics; do not claim a report was logged or stored when it was not.
- [x] Real MCP route test applies shipped observability migrations and queries the stored report.
- [x] Missing-binding and refused-write controls return a truthful failed status.
- [ ] Verify on staging with sanitized evidence and clean up.

## Preflight and design

Classification: business logic, public surface, security sensitive, cross-component.
One insert and the existing strict readback determine the response. Behavioral tests
cover the success/failure boundary; no new lifecycle or concurrent protocol needs TLC.
No migration, dependency or tunable is needed. The feature branch reuses its dedicated
SAM checkout. Existing unrelated runtime configuration edits are excluded.

The coordinator chose dashboard storage without automatic incident triage. The mapping
is low → info, medium → warn, high/critical → error, with source `api`. The message
labels the original severity; context retains severity/category and verified token
attribution. Reports have distinct server-issued IDs in a reserved namespace; neither
agent arguments nor browser errors can set an API report identity.

`persistErrorBatchStrict` verifies the canonical row after writing it. A missing binding,
thrown write, or silently ignored insert cannot produce `reported`. Redaction precedes
bounding. Stronger opaque-credential/key/URI scrubbing is report-only, composed with
the unchanged canonical helper; fork history and incident signatures retain their
established behavior. Diagnostic truncation cannot discard attribution. An impossibly small metadata
budget returns `report_failed` rather than acknowledging a metadata-free sentinel.

## Downstream reader inventory

| Reader                                                                                      | Effect of stored reports                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `platform-feedback-triage/runner.ts` and `grouping.ts`                                      | Exclude server-issued report identities before the selection limit and grouping. Arbitrary agent text cannot create incidents or misleading shared signatures. Ordinary errors still enter triage. |
| `platform-feedback-triage/watched-recurrence.ts`, `platform-feedback-incidents/watching.ts` | Reports cannot increment watched signatures or trigger spike escalation because they never enter grouping.                                                                                         |
| `scheduled/incident-triggers.ts`, `platform-feedback-incidents/dispatch.ts`                 | No report-derived incidents reach task dispatch. Existing severity, batch, rate-window, lease and attempt bounds remain.                                                                           |
| `observability-summary.ts:purgeExpiredErrors`                                               | Same age/global row limits; report rows are evicted before ordinary errors when over the cap. A real SQL regression proves oldest-first alone evicts an ordinary error.                            |
| `routes/admin/observability.ts`, `observability-errors.ts:queryErrors`                      | Reports appear in existing filtered/paginated admin results with severity in the message/context and workspace/task/session/user correlation. Health/trend aggregates count them normally.         |
| `scripts/quality/check-observability-noise.ts`                                              | High/critical reports are error rows and participate in its existing exact-message recurrence groups. Low/medium reports do not. Script and thresholds unchanged.                                  |
| `fleet-ops/timeline-sources.ts`, `fleet-ops/session-story.ts`, operations error search      | Reports become correlated diagnostic evidence; these reads do not create work.                                                                                                                     |
| `diagnostic-incident-reconciliation.ts`                                                     | Its VM-agent error source filter excludes these API reports; no VM artifact-repair incident is created.                                                                                            |

The MCP route's existing per-task/agent/workspace rate limiter defaults to 120 requests
per 60 seconds. Report storage also shares the configured age and row cap (defaults:
30 days and 100,000 rows). Retention prioritizes report eviction so these writes cannot
displace ordinary retained errors when the purge runs. One snapshot computes the
excess and selects each class through the shipped age index, avoiding a full-table
sort. Sparse classes can still require a linear index walk. Selected IDs are deleted
in batches of at most the canonical 100 D1 parameters, with no other reserved binds.
A 600-report overflow takes six deletes instead of 600; a 600N overflow takes 6N.
The row target is enforced by a five-minute sweep. One saturated MCP identity can add 600 reports per five-minute
interval with the default request limit; N saturated identities can add 600N. A delayed
sweep permits further overshoot. This is not an admission-time storage cap. Triage
selection shrinks and retains its existing candidate cap.

## Implementation and verification checklist

- [x] Reproduce through real MCP HTTP routing, token/lifecycle checks, both shipped
      observability migrations and a real SQLite engine: one collected test failed
      because no canonical row was stored. No historical incident was recovered.
- [x] Reuse strict observability persistence, valid source/levels and verified attribution.
- [x] Bound/redact diagnostics before persistence; preserve metadata outside truncation.
- [x] Truthful absent-binding, rejected-write and silently ignored-write controls.
- [x] Keep invalid-parameter responses; update tool description and the older mocked test
      that incorrectly expected success without a database.
- [x] Add real triage exclusion and ordinary-error admission controls, unique reports,
      source-forgery control and retention-cap protection.
- [x] Remove each new guard once and record the tests failing for the intended reason.
- [x] Finish lint, typecheck, full tests and build; complete local specialist reviews.
- [ ] Open/subscribe to PR; integrate current main before staging proof.
- [ ] Reserve staging in turn, send a real workspace-token report, show stored row/admin
      view, annotate/review/upload video, record noise counts and promptly delete fixtures.
- [ ] Archive only with completed checklist; finish ready-PR CI/CodeRabbit/review gates.
- [ ] Merge, monitor the merge commit's main CI, and report release verification still due.

## Validation so far

- Baseline root lint: 22 packages passed (one existing web hook warning); baseline root
  typecheck: 36 tasks passed.
- Focused regression set: 6 test files, 370 tests passed, including the route, legacy MCP
  validation, triage, persistence and retention suites. Main-database fixtures substitute
  schema-derived tables without defaults; observability uses the complete shipped SQL.
  The ordinary-error control verifies actual triage-row admission, not external model work.
- Latest route suite: 40 tests passed; the route plus legacy MCP suite passed 298 tests.
  Includes storage exception secrecy, a committed write with failed verification,
  and a secret crossing the oversized diagnostic preview boundary.
- Final API lint/typecheck and root build (18 tasks) passed. Local specialist reviews
  passed, including the scope and category corrections. Full monorepo validation
  passed with serial packages and two Vitest workers: 21 package JSON reports all
  successful, 33,105 tests passed, zero failures and nine existing skips. API:
  21,050 passed and eight existing skips. No new skips or timeout increases;
  incidental concurrent-load timing failures are tracked in the adjacent backlog.

| Removed protection                                              | Regression that failed                            |
| --------------------------------------------------------------- | ------------------------------------------------- |
| Strict helper readback                                          | Ignored-insert refusal                            |
| Triage exclusion; server report namespace (separately)          | All four severities excluded, distinct rows       |
| Marker API-source condition                                     | Client cannot forge exclusion                     |
| Report-first retention order                                    | Ordinary error survives a report flood at the cap |
| UTF-8 diagnostic bound                                          | Oversized multibyte diagnostics bounded           |
| Metadata-size refusal                                           | Undersized context cannot produce reported        |
| Nested sensitive-key redaction; free-text patterns (separately) | Secrets absent from stored rows                   |
| Omission of raw storage exceptions from logs                    | Secret-echo failure emits only a safe warning     |
| Tiny diagnostic truncation-marker budget                        | Impossible diagnostic budget returns failure      |
| Complete authentication scheme and header consumption (separately) | Short/long auth values and all cookie values hidden |
| URI scheme coverage, empty username, whole-scheme boundary (separately) | Database credentials hidden; long harmless input bounded |
| Escaped quotes, structured credentials, consumed-match skip (separately) | Full secret removed, harmless suffix preserved |
| Whole assignment identifier boundary                            | Long harmless assignment scanning bounded         |

Each of these twenty surgical mutations produced the intended assertion failure with test
collection intact. Every source file was restored. The redundant explicit binding check
was removed permanently: the strict helper's failure already reaches the truthful catch,
and the missing-binding control passes through that production path.

## Review scope correction

The first draft widened shared secret redaction. Coordinator review found this could
truncate later fork-history prose after an unmatched credential-like quote/brace and
change existing diagnostic/triage signatures. Five added controls failed on that draft
(two history, two signature, one ordinary metadata/prose case). Both shared helper files
were restored exactly to main. The stronger scanner, suffix classifier and URI rule now
live in the report-only helper; all 39 route cases and five scope controls passed.
Security/platform re-review passed. All twenty relocated guard mutations again failed
the intended assertions and were restored.

A final metadata control exposed category truncation by the unrelated message-column
budget. With message limit eight, `network-connectivity` was shortened in context even
when context had room. The real-route control failed before removing that clamp;
the full redacted category is now preserved, while strict persistence bounds the
message and the existing context-size refusal handles oversized metadata. All forty
route cases and five scope controls passed; all three reviewers reaffirmed PASS.


## Ready-review regressions

CodeRabbit identified an opaque-credential leak in JSON-escaped log strings and
retention cost concerns. Three real MCP-route cases with one, two and three JSON
escape layers failed before the report-only delimiter fix. They cover complete
multiword values and escaped interior quotes. Two more cases shorten the message
before the original closing quote would appear, proving redaction precedes bounding
and preserves the harmless following field. Unmatched ordinary quote/brace prose
remains intact. Both shared redactors still match main exactly.

Local security review then found repeated scans of an unsuccessful backslash run
inside a structured credential. A 60 KB regression took over five seconds before
the linear scan fix and passes its generous two-second local CPU allowance after.
This is an algorithmic regression control, not a Worker wall-time measurement.

The 100,001-row shipped-SQL plan test failed before replacing the full-table CASE
sort with indexed class selections. A 201-row overflow initially issued 201 deletes;
it now issues three statements with 100, 100 and one bound ID. No extra binds are
reserved by DELETE. The count and both class selections share a single SQL snapshot;
no new state/concurrency protocol was introduced. Behavioral tests and real query
plans cover the unchanged atomic SQL contract. Six former mocked purge tests now
exercise shipped SQLite migrations. A real scheduled Workers/D1 test also crosses
three delete batches. Counters reflect actual deletion changes, including harmless
concurrent duplicate deletes and pre-existing legacy NULL-ID behavior.


Eleven review-fix mutations each failed their intended collected test and were restored:
escaped key recognition; value delimiter depth; interior quote handling; nested escape
modulus; linear backslash-run scanning; redaction before shortening; indexed selection;
report-first priority; bounded delete parameters; batched write count; real D1 parameter
ceiling. The unbounded 201-ID DELETE failed on real Miniflare D1 as well as the
explicit-limit SQLite adapter. The final focused set passes 381 tests in seven files,
including 48 real-route cases. API lint/typecheck and the root build passed. The
pre-review full monorepo run remains the 33,105-test baseline; final-head CI is tracked
separately in the PR and local workflow state.


Ready CI then exposed an older ingestion fixture whose hand-written table omitted
the shipped age index. Both scheduled-purge cases failed with that fixture; all 36
ingestion cases pass after loading every shipped observability migration instead.
This correction changes tests only. Staging must confirm the index exists and a real
scheduled purge completes; post-release production checks must confirm purge completion too.
