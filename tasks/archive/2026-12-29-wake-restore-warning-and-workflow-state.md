# Wake restore warnings and workflow state

## Problem

A failed automatic restore can leave a fresh agent with a queued message and no recovery
instructions. Repository workflow guidance also calls a Git-ignored checkpoint snapshot-visible.
Keep the existing recovery and snapshot mechanisms; never capture ignored files generally.

## Research and preflight

Classes: business-logic-change, cross-component-change, docs-sync-change.

- Production investigation is read-only. Retained timeline confirms a fresh agent start and the
  chat contains the failed-restore notice before that start. No restore trace is retained for
  the requested window; the historical node is deleted. The download-timeout hypothesis is
  unproven. Main already contains the separate download client and slow/stalled-download tests
  from #3347. Do not add a speculative second download fix.
- Bootstrap constructs recovery instructions with `failedRestoreAgentInstructions` after
  `keepSaveAfterFailedRestore`, then calls the asynchronous node `/start`. Queued messages use
  `/prompt`; investigate admission between agent readiness and the initial bootstrap prompt.
- The environment-report handler writes to `errors`, absent from the observability migrations.
  This is a separate cause; reproduce and track separately as requested.
- WIP snapshot trees use ordinary Git staging. `.do-state.md` is ignored, but its quality test
  force-adds it and therefore cannot detect the production omission. `.workflow-state.md` is
  already unignored. The existing runtime-state quality guard forbids publishing both.
- #3351 overlaps agent startup. Its owner was messaged before edits. Do not redo Instant fixes.

Verification depth: ordinary Git contract at level 1; startup/prompt admission at level 2 while
reusing the existing atomic next-prompt note. Escalate if investigation changes wake authority or
introduces another concurrent state owner.

| Order                                          | Expected first model input                         |
| ---------------------------------------------- | -------------------------------------------------- |
| Restore fails; bootstrap prompt admitted first | Existing failed-restore instructions, once         |
| Restore fails; queued message admitted first   | Same instructions, once, with that message         |
| Prompt admission refused                       | Instructions remain pending for an accepted prompt |
| Restore succeeds                               | No failed-restore instructions                     |

## Checklist and acceptance

- [x] State A1 cause with evidence, or explicitly undetermined; run main's download regression.
- [x] Reproduce warning loss through the real entry point; fix the existing path.
- [x] Test peer, schedule, event and human wake inputs plus successful-restore control.
- [x] Reproduce the report-storage defect and file its separate backlog cause.
- [x] Make `.do-state.md` visible to ordinary snapshot staging and keep commit guard effective.
- [x] Remove force-add from the snapshot test and prove ignored `.tmp/` stays excluded.
- [x] Update repeated guidance, including sleep limits and `.tmp/` loss.
- [x] Run context-budget and relevant quality checks; local specialist review.
- [ ] Staging failed-restore peer wake, recover files, annotated MP4 and cleanup.
- [x] PR links on both ideas; leave completion until shipped; post-release checks in PR.

## Evidence

No raw logs, diagnostics, environment values or transcript content belong in this public file.
Current staging2 reservation starts 2026-12-29 13:27 UTC; reconcile before use.

Local evidence: all 35 Workers handoff tests pass, including nine new cases (four wake sources
with kept and unrecoverable saves, plus successful restore); 32 real kept-save integration tests
pass. Native legacy/versioned startup and receipt-refusal cases pass with the race detector.
Eight focused mutations detect publication, invocation, empty/repeated setup, command handling,
late-after-admission setup, and system-origin mirror regressions. Go and test reviewers' findings
are addressed; documentation review passes. The full local repository suite passes 39 tasks,
including 20,687 API tests (eight skipped), plus lint, build and typecheck.

The full local Go server run is not green: six snapshot-fixture failures also reproduce on the
unchanged baseline in this live harness environment. A port-probe control passed on rerun; the
moved-source contract checks pass after updating their source list. Focused native, race, eviction
and source-contract checks pass. Clean-runner CI remains required.

CodeRabbit's two follow-up findings are fixed: the existing prompt attempt distinguishes
admission from invocation, and startup text keeps its existing system-origin transcript mirror.
Both regressions failed before the fixes and pass afterward. No new notification path was added.

This implementation record is archived at the workflow's pre-review checkpoint. Controlled
staging failure/recovery, annotated MP4, resource cleanup and final CI remain explicit gates in
[PR #3374](https://github.com/raphaeltm/simple-agent-manager/pull/3374); archiving this file does not
claim those operations have finished. Original ideas remain open until production release.
