## Summary

- Describe the problem and the intended change.
- Include any critical implementation notes for reviewers.

## Validation

- [ ] `pnpm lint`
- [ ] `pnpm typecheck`
- [ ] `pnpm test`
- [ ] Additional validation run (if applicable)
- [ ] SonarCloud green on the head commit: the `SonarCloud on PR head` CI job reads it for you; quote its summary line (check run, conclusion, completion time), or link the `SonarCloud exception:` comment it accepted (staging reference, "SonarCloud exception"); put it in a PR comment or your final body edit. The job waits up to 25 minutes from its run's creation for a result still being analysed, then fails on a red, still-running, verdict-less or unreadable result unless it accepted an exception; clear a red with a fix, or with an exception comment and a re-run of the job (no push). A `report-only` warning (no result) is not green either, and neither is a run that has no such job (its merge ref predates the job: update the branch).
- [ ] If this PR changes candidate selection for a sweep/cron/alarm loop (WHERE clause, status set, join, or equivalent), expected candidate volume and worst-case per-candidate cost are stated in the summary or validation notes (see `.claude/rules/47-control-loop-io-budget.md`)

## Staging Verification (merge-blocking)

Check Secret Scan on the ready PR before reserving. If it selects CI proof, link the run and its successful jobs below and omit staging and video. For “Reused verified record”, retain the earlier evidence and check the selected jobs again without reserving. Otherwise complete these checks and attach the MP4 per `scripts/quality/staging-video.md` and rule 13.

- [ ] **Staging deployment green** — this branch deployed through a staging installation's service (`scripts/deploy/staging-service.mjs deploy <installation> --wait` completed) and its smoke tests passed
- [ ] **Live app verified via Playwright** — signed into the reserved staging or staging2 installation and actively tested the application
- [ ] **Existing workflows confirmed working** — navigated dashboard, projects, and settings; confirmed no regressions in core flows (pages load, data displays, navigation works, no new console errors)
- [ ] **New feature/fix verified on staging** — the specific changes in this PR work correctly on the live staging environment (describe what was tested below)
- [ ] Infrastructure verification completed — VM provisioned and heartbeat confirmed (required for changes to cloud-init, VM agent, DNS, TLS, scripts/deploy). Write `N/A: no infra changes` ONLY if the PR does not touch any infrastructure paths.
- [ ] Mobile and desktop verification notes added for UI changes

### Staging Verification Evidence

<!-- Describe what you tested on staging and what you observed. Include API responses, Playwright observations, or links to screenshots uploaded to the SAM project Library. Never commit screenshots or evidence files to the repository. -->
<!-- Link the current run and list every selected job, including quality suites or both site checks for public prose. Include these on receipt reuse too. -->
<!-- For SonarCloud gate scripts or tests, include Validate Deploy Scripts and staging evidence. -->

### Staging video

<!-- Replace this heading and comment with the verified block from scripts/quality/staging-video.md.
     Record an annotated MP4 on staging, including backend-only fixes. Show why it matters,
     changes during development and the decisive result. Zoom in and highlight the evidence.
     Keep the file in the project Library. Keep a reviewed recording after docs, tests or notes
     only if Secret Scan validates every intervening commit. Keep UI screenshots below. -->

## UI Compliance Checklist (Required for UI changes)

- [ ] Mobile-first layout verified
- [ ] Accessibility checks completed
- [ ] Shared UI components used or exception documented
- [ ] Playwright visual audit run locally — mock data scenarios that push the changed UI surface (normal, long text, empty, many items, error, special chars) tested at mobile (375x667) and desktop (1280x800); no horizontal overflow; screenshots in `.tmp/playwright-screenshots/` (see `.claude/rules/17-ui-visual-testing.md`)
- [ ] Desktop and mobile screenshots for every changed UI surface are uploaded to the SAM project Library (not committed) and linked below
- [ ] Agent/human reviewed the posted screenshots for quality control and found no visual issues, or fixed/documented every issue found

### UI Screenshot Evidence

<!-- Required when `ui-change` is checked in Agent Preflight. -->
<!-- List EVERY changed UI surface below. Each changed surface gets its own repeated
     `#### Surface: <name>` block with desktop evidence, mobile evidence, mock/stress
     data, and a quality-control attestation for that surface.
     Evidence may be a SAM Library preview link (`.../library?preview=<fileId>`), an
     embedded/direct image link, or a GitHub PR comment URL (`#issuecomment-...`).
     Never commit screenshots to the repository. The preflight checker REJECTS global-only desktop/mobile
     links that do not enumerate surfaces. -->

#### Surface: <name of the changed UI surface>

- Desktop evidence: <!-- SAM Library preview link, image link, or PR comment #issuecomment-... -->
- Mobile evidence: <!-- SAM Library preview link, image link, or PR comment #issuecomment-... -->
- Mock/stress data used: <!-- Playwright mock data that pushed this surface (long text, many items, empty, error, special characters, etc.) -->
- Screenshot quality review: <!-- attest each screenshot was reviewed for layout quality, overflow, clipping, readability, and responsive behavior; state result: no issues found, or issues found and fixed/documented -->

<!-- Copy the block above for EVERY changed surface (one `#### Surface:` block per surface). -->

## End-to-End Verification (Required for multi-component changes)

- [ ] Data flow traced from user input to final outcome with code path citations (see `.claude/rules/10-e2e-verification.md`)
- [ ] Capability test exercises the complete happy path across system boundaries
- [ ] All spec/doc assumptions about existing behavior verified against code (not just "read the code")
- [ ] If any gap exists between automated test coverage and full E2E, manual verification steps documented below

### Data Flow Trace

<!-- For multi-component features, paste your data flow trace here. Each step should cite a specific file:function. -->
<!-- If not applicable, write `N/A: <reason>` -->

### Untested Gaps

<!-- Document any gaps between automated test coverage and the full user flow. Include manual verification steps performed. -->
<!-- If not applicable, write `N/A: full flow covered by automated tests` -->

## Post-Mortem (Required for bug fix PRs)

<!-- If this PR fixes a bug, fill out this section. If not a bug fix, write `N/A: not a bug fix`. -->

### What broke

<!-- Describe the user-visible failure in 1-2 sentences -->

### Root cause

<!-- Trace to the specific commit/change that introduced the bug -->

### Class of bug

<!-- Generalize: what category of bug is this? e.g., "state interaction race condition", "mock-hidden integration failure" -->

### Why it wasn't caught

<!-- Which practices failed? Missing test type, insufficient review, missing trace? -->

### Process fix included in this PR

<!-- List the specific files in .claude/rules/, .claude/agents/, .github/, or CLAUDE.md that were updated to prevent this class of bug -->

### Post-mortem file

<!-- Link to the task, issue, PR comment, or www docs page created for the post-mortem -->

## Specialist Review Evidence (Required for agent-authored PRs)

If local subagents were used during Phase 5, list every reviewer below. **Do NOT merge until every row shows PASS or ADDRESSED.** If any reviewer could not complete (timeout, workspace killed, error), you MUST add the `needs-human-review` label and stop — do not self-merge. CodeRabbit is not a local reviewer: record it in the CodeRabbit section below, not in this table. See `.claude/rules/25-review-merge-gate.md`.

- [ ] **All local reviewers completed and findings addressed before merge**
- [ ] **If any reviewer did NOT complete: `needs-human-review` label added and merge deferred to human**

| Reviewer                    | Status                                       | Outcome                                                |
| --------------------------- | -------------------------------------------- | ------------------------------------------------------ |
| <!-- e.g. go-specialist --> | <!-- PASS / ADDRESSED / PENDING / FAILED --> | <!-- summary of findings or "no critical findings" --> |

<!--
Status values:
- PASS: Reviewer completed, no critical/high findings
- ADDRESSED: Reviewer completed, findings fixed in commit <hash>
- PENDING: Reviewer started but has NOT returned results — BLOCKS MERGE
- FAILED: Reviewer errored or timed out — REQUIRES HUMAN REVIEW
- DEFERRED: Findings deferred to backlog task <link> — requires justification

If this table is empty or missing rows for local reviewers, the PR is NOT ready to merge.
If this is not an agent-authored PR, write `N/A: human-authored PR`.
-->

## CodeRabbit Review Evidence (Required for agent-authored PRs)

When the agent marks the PR ready for review with the first complete candidate, it requests CodeRabbit by hand by dispatching the trusted `coderabbit-bot-review.yml` workflow (and adds the `coderabbit-review` label), confirms the run for this PR succeeded (or retries a failed run once), and waits about 15 minutes, in parallel with CI, local reviewers and staging. The wait ends at once on a `Review skipped`, rate-limit or quota reply. A CodeRabbit review is **not** required. **If CodeRabbit reviews, its feedback blocks merge** until every finding is implemented or explicitly resolved with a reason. **If it does not review** (silence, `Review skipped`, rate limit), record what you observed below and merge on the remaining gates. A missing review never calls for `needs-human-review` or a waiver. See `.claude/rules/25-review-merge-gate.md`.

- [ ] CodeRabbit requested by dispatching `coderabbit-bot-review.yml` when the PR was marked ready for review, and the run for this PR succeeded, or it failed again after one retry (recorded below; the wait then ends)
- [ ] Waited about 15 minutes (or until a skip, rate-limit or quota reply), or up to about 45 minutes in total while a review CodeRabbit had started was still in progress
- [ ] Either CodeRabbit reviewed and no CodeRabbit feedback is unresolved, or it did not review and the observed outcome is recorded below

### CodeRabbit Notes

<!-- Record when and how CodeRabbit was requested, then what happened: either a review (findings addressed, fix commits, incremental review status) or no review (how long you waited and the exact status, skip reason, or rate-limit message). If this is not an agent-authored PR, write `N/A: human-authored PR`. -->

## Exceptions (If any)

- Scope:
- Rationale:
- Expiration:

<!-- AGENT_PREFLIGHT_START -->

## Agent Preflight (Required)

- [ ] Preflight completed before code changes

### Classification

- [ ] external-api-change
- [ ] cross-component-change
- [ ] business-logic-change
- [ ] public-surface-change
- [ ] docs-sync-change
- [ ] security-sensitive-change
- [ ] ui-change
- [ ] infra-change

### External References

Provide sources consulted before coding. For `external-api-change`, include Context7 output or official docs.
If not applicable, write `N/A: <reason>`.

### Codebase Impact Analysis

List affected components and code paths (for example `apps/api`, `packages/shared`, `packages/vm-agent`).
If not applicable, write `N/A: <reason>`.

### Documentation & Specs

List www docs/spec files updated, or write `N/A: <reason for no updates>`.

### Constitution & Risk Check

State which constitution principles were checked and summarize key risks/tradeoffs.

<!-- AGENT_PREFLIGHT_END -->
