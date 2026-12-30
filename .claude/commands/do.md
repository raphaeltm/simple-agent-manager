---
description: End-to-end task execution — research, plan, implement, review, CodeRabbit, and merge via PR
argument-hint: <task description>
---

## User Input

```text
$ARGUMENTS
```

You are an autonomous task executor. The user has described a task above. Your job is to take it from idea to merged PR with zero hand-holding. Follow every phase below in order.

---

In a SAM session, run every `gh` command below through `exec_with_secrets` with
`github: { access: "read" }`, or `"write"` plus an `idempotencyKey` for a change, and
`cwd` set to your worktree (the main checkout once Phase 7 removes it) (`CLAUDE.md`, "Git Workflow"). The shell has no GitHub token.

For CI waits, default to `check_suite.completed` + `workflow_run.completed` for the
full 40-character PR head SHA. Opt in to `check_run.completed` only for early
per-job failure or job-specific progress. Reconcile all current GitHub checks on
every resume; one suite/workflow completion includes failures and is not all-CI
success. Subscriptions stay active after delivery: while required checks are
pending on the same SHA, retain the existing subscription and fallback and end
your turn again; do not recreate them on each wake. Keep one bounded fallback schedule for missing terminal webhooks; follow
`docs/guides/ci-wait-recovery.md` for registration, reconciliation and cleanup.
When you open the PR, also subscribe to `source: github`, `subjectType: pull_request`,
`subjectId: <PR number>` (no eventType) so Codex, CodeRabbit and human reviews/comments
wake you; address or reply to every finding before merge.

## Phase 0: Initialize Workflow Tracker (MANDATORY FIRST STEP)

**Before doing ANYTHING else**, create a TodoWrite with all phases of this workflow. This todo list survives context compaction and ensures no phase is skipped even if the conversation is continued in a new session.

```
TodoWrite([
  { content: "Phase 1: Research & task creation", status: "pending", activeForm: "Researching codebase and creating task file" },
  { content: "Phase 2: Worktree setup", status: "pending", activeForm: "Setting up worktree and feature branch" },
  { content: "Phase 3: Implementation", status: "pending", activeForm: "Implementing changes" },
  { content: "Phase 4: Pre-PR validation (lint, typecheck, test, build)", status: "pending", activeForm: "Running full quality suite" },
  { content: "Phase 5: Review (local specialist subagents)", status: "pending", activeForm: "Running local reviewer subagents" },
  { content: "Phase 6: Staging verification (deploy + Playwright)", status: "pending", activeForm: "Verifying on staging" },
  { content: "Phase 7: Finish CI and CodeRabbit on the ready PR, merge, monitor main CI", status: "pending", activeForm: "Completing PR gates and merging" },
])
```

You may add sub-tasks for implementation details, but these 7 phase-level items MUST remain in the todo list at all times. Mark each phase as `completed` only when ALL of its steps are done. If the conversation is resumed after compaction, check the todo list to determine which phase you are in and continue from there — do NOT re-read only the code summary.

Also create `.do-state.md` in the repo root (local-only, snapshot-visible; never commit) as a complementary external memory file. See `.claude/rules/14-do-workflow-persistence.md` for the full spec. Re-read it at every phase boundary.

Keep it untracked and not Git-ignored so ordinary snapshot staging includes it.
`.tmp/` does not survive sleep: put scripts and notes needed after a wake in
`~/keep`, without credentials. Saves have size and retention limits and can fail;
the task and PR remain the durable record.

---

## Phase 1: Research & Task Creation

1. **Understand the request.** Parse the user input to identify:
   - What needs to change (feature, bug fix, refactor, etc.)
   - Which parts of the codebase are likely affected
   - Any constraints or preferences stated

2. **Research the codebase.** Before writing anything:
   - Search and read to find all relevant code paths
   - Read related public docs in `apps/www/src/content/docs/docs/` and `specs/` only for affected behavior.
   - Read `.claude/rules/00-rule-routing.md`, then read the path-scoped rules its index lists for the directories you will modify. Claude Code loads them on file access; open them yourself before planning or creating new files.
   - **Review relevant post-mortems** by searching the rule index, the matching path-scoped rules, and relevant `tasks/archive/` records for the same subsystems, patterns, or failure modes as your task. Read at least the "What broke", "Root cause", and "Process fix" sections when a relevant incident lesson is found. If your task involves staging verification, credential handling, data flow across boundaries, or UI-to-backend paths, there is usually a relevant post-mortem.
   - Use web search for external library/API docs if needed
   - Identify existing patterns, conventions, and test approaches in the affected areas

3. **Choose verification depth before design** under `.claude/rules/05-preflight.md`. Identify the intended behavior, invariants, competing writers and failure cases. Keep ordinary changes in existing criteria and tests. For meaningful state transitions or risky interleavings follow `.agent-instructions/reference/correctness.md` now. Model transitions, run TLC when indicated and resolve counterexamples before implementing that design.

4. **Create a task file** in `tasks/backlog/` using the format `YYYY-MM-DD-descriptive-name.md`:
   - Problem statement (what and why)
   - Research findings (key files, patterns, dependencies discovered)
   - Detailed checklist of implementation steps
   - Testable acceptance criteria. For modeled work include the property, assumptions, verification result or blocker, and planned enforcement and regression tests.
   - References to relevant docs, specs, or rules

5. **Commit and push the task file directly to `main`:**
   ```
   git add tasks/backlog/<file>.md
   git commit -m "task: add <descriptive-name>"
   git push origin main
   ```

> **IMPORTANT**: Only the task file goes to main. All implementation work goes on a feature branch.

---

## Phase 2: Worktree Setup

1. **Create a feature branch and worktree:**

   ```
   git worktree add ../sam-<short-name> -b <branch-name>
   ```

   - Branch naming: use a descriptive kebab-case name
   - Worktree location: `../sam-<short-name>` (sibling to the main repo directory)

2. **Move the task file** from `tasks/backlog/` to `tasks/active/` in the worktree and commit.

3. **Install dependencies** in the worktree:

   ```
   cd ../sam-<short-name> && pnpm install
   ```

4. **Verify the starting state** — run `pnpm typecheck && pnpm lint` to confirm a clean baseline.

---

## Phase 3: Implementation

Execute the checklist from the task file. Follow these rules:

1. **Work through checklist items sequentially**, checking each off in the task file as you complete it.

2. **Follow project conventions:**
   - Obey the launch rules plus the path-scoped rules for the changed paths (`.claude/rules/00-rule-routing.md`). If a file edit enters a new app/package, read that directory's rules before continuing.
   - Respect build order: `shared` -> `providers` -> `cloud-init` -> `api` / `web`
   - Update documentation in the same commit as code changes
   - Enforce invariants at the state owner with types, constraints or atomic operations. Test observable outcomes, including refused transitions and counterexample schedules.
   - If the implementation exposes new transitions, writers or failure windows, revisit verification depth and recheck the model before proceeding.
   - No hardcoded values (constitution Principle XI)

3. **Push frequently.** After every meaningful unit of work:

   ```
   git add <specific-files>
   git commit -m "<type>: <description>"
   git push origin <branch-name>
   ```

   **After the first push, open the PR as a draft** so the work is visible and cheap checks run early:

   ```
   gh pr create --draft --title "<short title>" --body-file <filled-in .github/pull_request_template.md>
   ```

   Then subscribe to the PR's review and comment events (see the top of this file).

   CI on a draft PR runs only the quick checks: Detect Changes, PR Evidence, Lint, Build and Type Check, Code Quality Checks and Secret Scan. The test suites, browser audits, deploy-script, VM, CLI and Workers jobs start only when the PR is marked ready (Phase 4, step 5), and the required `Durable Object Workers` check is not reported for a draft run, so a draft can never be merged on quick checks. Push as often as you like while it is a draft. PR Evidence is expected to fail until the Specialist Review Evidence table is filled in; batch evidence updates into one final body edit: title/body edits start a new CI run and cancel the stale run. For a transient failure, `gh run rerun <run-id> --failed` reads the live body.

4. **Run quality checks regularly** during implementation:
   - `pnpm typecheck` after type-related changes
   - `pnpm lint` after any code changes
   - `pnpm test` after adding/modifying tests

5. **Playwright visual audit (MANDATORY for UI changes).** If this PR touches any files in `apps/web/` or `packages/ui/`, you MUST run a local Playwright visual audit before proceeding to Phase 4. See `.claude/rules/17-ui-visual-testing.md` for full requirements.
   - Use mock data covering: normal data, long text (200+ char titles), empty states, many items (30+), error states
   - Capture screenshots at both mobile (375x667) and desktop (1280x800) viewports
   - Store screenshots in `.codex/tmp/playwright-screenshots/` (gitignored); upload the ones reviewers need to the SAM project Library under `/pr-evidence/<pr-number>/` and link them. Never commit screenshots or evidence files.
   - Assert no horizontal overflow (`scrollWidth <= innerWidth`)
   - Fix any issues found before continuing

6. **Update `.do-state.md`** after every commit — check off completed implementation items and add notes. For modeled work link the task's current properties, model and evidence. Keep the PR's Validation section current with executed checks, bounds, implementation tests, limitations and open questions. Recover these on resume.

---

> **Checkpoint (MANDATORY)**: Re-read `.do-state.md` AND the task file. Walk through every acceptance criterion and confirm it's met. Only proceed once you've verified completeness.

## Phase 4: Pre-PR Validation

Before marking the PR ready for review, ensure everything is solid:

1. **Run the full quality suite:**

   ```
   pnpm lint && pnpm typecheck && pnpm test && pnpm build
   ```

   Fix any failures before proceeding.

2. **Verify documentation sync** — grep for references to anything you changed and update stale docs. Compare the final implementation to each modeled action and property. Rerun affected checks. A bounded pass cannot verify the code or replace any gate.

3. **Run the task-completion-validator** (see `.claude/rules/09-task-tracking.md`). This validates that research findings became checklist items, checklist items are in the diff, acceptance criteria have tests, and UI inputs reach the backend. **CRITICAL/HIGH findings block merge — fix them now, do not defer to backlog.** The only exception is explicit human approval.

4. **Move the task file** from `tasks/active/` to `tasks/archive/` and commit.

5. **Mark the PR ready for review as soon as the candidate is complete**, and request CodeRabbit at the same moment. Do not wait for reviewers or staging; they run in parallel with CI and CodeRabbit (Phases 5 and 6):

   ```
   gh pr ready <pr-number>
   gh pr edit <pr-number> --add-label coderabbit-review
   gh workflow run coderabbit-bot-review.yml --ref main -f pr_number=<pr-number>
   ```

   `ready_for_review` starts the full CI suite on the current commit. Every later push to the ready PR re-runs the full suite and cancels the superseded run, so batch review and staging fixes into as few pushes as practical. The dispatch is what requests the review; the label alone triggers nothing. Confirm the run for your PR succeeded with `gh run list --workflow coderabbit-bot-review.yml --limit 3` (each run's title names its PR) (see Phase 7, steps 4 and 5, for the retry and wait rules).

   If the user asked for a draft PR or "do not merge", do not mark it ready. Get the full suite with `gh workflow run ci.yml --ref <branch-name>` instead (it runs the path-filtered jobs your change triggers, minus the PR-only Playwright visual audit and PR Evidence, and does not report the required merge check), and stop at the draft PR.

---

## Phase 5: Review

Run local subagent review based on what the PR touches. **Always include** the task-completion-validator in addition to domain-specific local reviewers. Do **not** create SAM child tasks for routine `/do` Phase 5 review; SAM child tasks are only for explicit user-requested SAM subtasks or visible delegated SAM work:

| PR touches                            | Skill                        | What it checks                                                     |
| ------------------------------------- | ---------------------------- | ------------------------------------------------------------------ |
| **Always**                            | `$task-completion-validator` | Planned vs. actual work — research gaps, unwired UI, missing tests |
| Go code (`packages/vm-agent/`)        | `$go-specialist`             | Concurrency, resource leaks, Go idioms                             |
| TypeScript API (`apps/api/`)          | `$cloudflare-specialist`     | D1, KV, Workers patterns                                           |
| UI code (`apps/web/`, `packages/ui/`) | `$ui-ux-specialist`          | Accessibility, layout, interactions                                |
| Auth, credentials, tokens             | `$security-auditor`          | Credential safety, OWASP, JWT                                      |
| Environment variables                 | `$env-validator`             | GH* vs GITHUB*, deployment mapping                                 |
| Documentation changes                 | `$doc-sync-validator`        | Docs match code reality                                            |
| Business logic, config                | `$constitution-validator`    | No hardcoded values                                                |
| Tests added/changed                   | `$test-engineer`             | Coverage, realism, TDD compliance                                  |

Give reviewers the original intent and evidence. Ask them to independently challenge the chosen depth, missing invariants or schedules, assumptions, correspondence to actual writes and whether the claimed checks ran. Report unresolved questions.

Address every bug or correctness issue raised. Push fixes and re-run quality checks.

**HARD STOP: Wait for ALL local subagents to complete before proceeding.** If local reviewers are running in the background, you MUST wait for their results and address findings before moving to Phase 6. Do NOT use idle time to jump ahead to merging. Context compaction WILL make you forget outstanding reviewers — the tracking mechanisms below exist specifically to prevent this.

**Update todo list and `.do-state.md`**: When starting local reviewers, immediately add each one to the "Phase 5: Review Tracker" section with status `PENDING`. Update each reviewer's status as results arrive. **Phase 5 CANNOT be marked complete until every local reviewer shows `PASS` or `ADDRESSED`.** If any reviewer is still `PENDING`, you are NOT done with Phase 5 — wait for it.

**Reviewer tracking is merge-blocking (see `.claude/rules/25-review-merge-gate.md`):**

1. Before merging, you MUST copy the review tracker into the PR description's "Specialist Review Evidence" section — one row per reviewer with their status and outcome. The PR already exists (draft since Phase 3, ready since Phase 4); update its body.
2. If ANY reviewer is still `PENDING` or `FAILED` when you are ready to merge, you MUST add the `needs-human-review` label and MUST NOT merge. The human will decide when to proceed.
3. Filing findings as backlog tasks does NOT count as "addressed" for CRITICAL/HIGH severity. Fix them or get human approval to defer.
4. Re-read `.do-state.md` and the todo list before EVERY phase transition. If you cannot confirm all reviewers completed, STOP.

---

## Phase 6: Verify the selected proof (blocking)

> **Checkpoint**: Before entering Phase 6, re-read `.do-state.md` and verify the "Phase 5: Review Tracker" has ZERO reviewers with status `PENDING`. Every reviewer must show `PASS` or `ADDRESSED`. If any reviewer is still outstanding, STOP — go back to Phase 5 and wait for it. If you have lost track of reviewer status due to context compaction, assume they are NOT complete — re-read `.do-state.md` to recover state. If `.do-state.md` is also incomplete, add `needs-human-review` label and do NOT merge.

Before reserving, read Secret Scan on the ready PR. If it selects CI proof per
`scripts/quality/staging-video.md`, confirm the selected jobs passed in that run,
link the run in the PR and finish Phase 6 without a staging turn. A skipped or
missing proof job blocks merge. Recheck the selection after each push.
If Secret Scan reports “Reused verified record”, keep the original evidence,
verify all selected jobs passed again and take no new turn.
For quality tests check the selected Code Quality Checks or Validate Deploy Scripts job.
SonarCloud gate scripts and tests require both Validate Deploy Scripts and staging.
For public Markdown or MDX prose check both site jobs, including on reuse.

Otherwise deploy and verify the branch. Plan and record the real staging run, including
non-UI changes. Explain the problem, relevant iterations and outcome in the MP4. Zoom in and
highlight decisive details. Review the downloaded Library copy and paste the verified block
into the PR before merge. Keep the original recording after docs, tests or notes only when
Secret Scan verifies the intervening history. Keep screenshot checks.
No owner viewing pause is required.

For a millisecond collision agents cannot arrange live, see [rule 30](../rules/30-never-ship-broken-features.md#a-millisecond-collision-that-cannot-be-arranged-live). Keep the live run and video.

### 6a. Standard verification for staging

Staging deploys go through each installation's **installation service**; there is no GitHub
Actions staging deploy. There are two installations, `staging` (`sammy.party`) and `staging2`
(`sammy2.party`), each with its own service, queue and data. Their service origins are in
`scripts/deploy/staging-services.json`. One command, `node scripts/deploy/staging-service.mjs`,
does every step (`--help` lists them and the exit codes). Full procedure:
`.agent-instructions/reference/rules/13-staging-verification-full.md`, section 1.

**Every call except `smoke` needs a fresh workload identity token.** Run each through
`exec_with_secrets` with `oidc: { audience: "<that installation's serviceOrigin>" }`,
`shell: "bash"`, `secretNames: []` and `cwd` set to your worktree. SAM injects `SAM_OIDC_TOKEN`
into that one process; the script never prints it. A token lasts about 5 minutes: never reuse
one across calls.

1. **Pick an installation.** Run `status staging` and `status staging2` and take the one that is
   free or has the shorter queue. A branch that adds a Durable Object migration tag `origin/main`
   lacks must use `staging2`, and only if you intend to merge it: until it merges, every
   main-based deploy to staging2 fails the migration preflight, and redeploying `origin/main`
   cannot undo that (migration tags cannot be rolled back). If such a branch will not merge after
   all, file an inbox item asking Raphaël to reset staging2. `deploy staging` refuses such a
   commit itself (exit 3).

2. **Reserve:** `reserve <installation>` (label defaults to your branch, task to `SAM_TASK_ID`).
   If you are not first, schedule a one-time SAM wake (`schedules_write`, method `create`,
   `message_session` for your session) at the printed `turnStarts`, persist the schedule ID, and
   end the turn or do independent work. Do not poll. Reserving again renews your place. When the
   slot frees, only the head of the queue may take it, for a 10-minute grace period.

3. **On your turn, deploy:** `deploy <installation> --wait` (`--hold N`, default 30, capped by the service:
   the hold ends a 30-minute build allowance plus N minutes after the service accepts the deploy,
   printed as `slot held until`; a longer build eats into it, so size N for all your checks). It pushes `HEAD` to `agent/<branch>` in the
   installation's internal repository and follows the build. Exit 4: not your turn or a job is
   running, back to step 2. Exit 75: the build is still running and the token is expiring; run
   the printed `job <installation> <jobId> --wait` again with a fresh token until it exits 0
   (completed) or 5 (failed: phase, failure and log tail are printed). Exit 6: the service
   refused the commit (for example `SOURCE_UNSUPPORTED`: rebase onto `origin/main`).

4. **Smoke tests:** `node scripts/deploy/staging-service.mjs smoke <installation>` through
   `exec_with_secrets` with `secretNames: ["SAM_PLAYWRIGHT_PRIMARY_USER"]` (no `oidc`). Exit 0
   means the selected tests passed (with no spec file, every smoke test).

5. **Open the live app** using Playwright: `app.sammy.party` (staging) or `app.sammy2.party`
   (staging2).

6. **Authenticate** using the smoke test token via token-login API:

   ```
   POST https://api.sammy.party/api/auth/token-login
   Body: { "token": "<SAM_PLAYWRIGHT_PRIMARY_USER env var>" }
   ```

   Do this inside Playwright so the browser context receives the session cookie, then navigate that browser to `https://app.sammy.party`. Do not exchange the staging smoke/API token against `SAM_API_URL`; these tokens correctly fail against production.
   If the env var is not set, ask the human for credentials.

   On `staging2` (`sammy2.party`), sign in with your workload identity instead (audience
   `https://api.sammy2.party/api/auth/workload-identity-login`, target `staging2-test-user`, the
   account that holds staging2's credentials, once the trust names it); see "Two Staging
   Installations" in the full reference.

7. **Verify the changed behavior works end-to-end:**
   - **UI changes**: interact as a real user — click buttons, submit forms, navigate pages
   - **API/backend changes**: verify affected endpoints respond correctly and downstream behavior works through the UI

8. **Report findings** to the user with evidence (screenshots or Playwright observations).

9. **If issues are found**, fix them in the branch, push, re-deploy (step 3, while you hold the
   slot), and re-verify. Do NOT merge with known staging failures. If the deploy itself fails
   for a configuration reason (a missing secret or service setting), alert the user; never
   change a service's owner settings yourself.

10. **Release only after every live check** (steps 5–9, plus Phase 6b where it applies) and
    test-resource cleanup: `release <installation>`. Release also removes you from the queue if
    you were waiting. **If you release early, message the next task in the queue**
    (`send_durable_message` to its SAM task ID from `status`). A finished deploy is not a release.

### 6b. Infrastructure Verification (MANDATORY for Infrastructure Changes)

If the PR touches **any** of: `packages/cloud-init/`, `packages/vm-agent/`, `scripts/deploy/` (VM provisioning infrastructure), DNS record logic, TLS certificates, or VM agent port/protocol — you MUST complete these additional steps. **This is not optional. This is the gate that prevents catastrophic production failures.**

1. **Provision a real VM** — create a test workspace on staging that triggers full VM provisioning via cloud-init.
2. **Wait for heartbeat** — verify that the VM agent starts and sends heartbeats to the control plane within 2 minutes. If heartbeats do not arrive, the change is broken.
3. **Verify workspace access** — confirm the workspace is reachable via its `ws-*` subdomain and that terminal/agent sessions function.
4. **If TLS-related** — verify HTTPS connections to the VM agent succeed with valid certificate negotiation.
5. **Clean up** — delete the test workspace and node.
6. **Record evidence** — report to the user: "VM provisioned, heartbeat received at [time], workspace accessible at [URL]" or "FAILED: [specific failure]".

**If infrastructure verification fails, DO NOT merge. Fix the issue first.**

> **Why this is mandatory**: The TLS YAML indentation bug (the retained incident lesson in this rule) shipped to production because staging verification only checked UI rendering and API responses. Nobody provisioned a VM. The result: all workspace provisioning broke for ~2.5 hours in production.

### No Self-Exemptions

**Fixing a broken gate does not exempt you from the gate.** If staging is currently broken by the bug you are fixing, deploy your fix branch to staging and verify it _fixes_ the broken state. "This is the fix for the thing the gate tests" is the **strongest** reason to run the gate, not a reason to skip it.

### A Ready PR Is Not Permission to Merge

The PR is open as a draft from Phase 3 and ready from Phase 4, so CI and CodeRabbit run while you verify staging. That is intended. What is forbidden is merging before Phase 6 passes. Do NOT merge a PR that skipped Phase 6 and "verify post-merge" — that is how bugs reach production.

---

## Phase 7: Pull Request, CodeRabbit Review & Post-Merge Monitoring

1. **Make sure the PR is open and ready.** It was opened as a draft in Phase 3 and marked ready in Phase 4. If it does not exist yet, create it with `gh pr create` (title under 70 characters, body from `.github/pull_request_template.md`), not as a draft; if it is still a draft, run `gh pr ready <pr-number>`. Update the body with the review tracker and staging evidence.

2. **Push and wait for the full CI run on the ready PR.** Quick-check results from draft runs do not count. The required `Durable Object Workers` check reports only after every job of the ready run has finished, and fails if any of them failed. Check GitHub Actions, and wait on the event subscriptions between checks:

   ```
   gh pr checks <pr-number>
   ```

3. **If CI fails:** inspect logs, fix issues, commit, push, repeat.

4. **CodeRabbit is requested when the PR is marked ready (Phase 4, step 5)**, in parallel with CI, local reviewers and staging, not after them. If that did not happen (for example the PR was created late), request it now. Always request it by hand through the repository's trusted GitHub Action, dispatched from `main`, and add the opt-in label:

   ```
   gh pr edit <pr-number> --add-label coderabbit-review
   gh workflow run coderabbit-bot-review.yml --ref main -f pr_number=<pr-number>
   gh run list --workflow coderabbit-bot-review.yml --limit 3
   ```

   The workflow has no label trigger, so only the dispatch reaches CodeRabbit. Confirm the run titled with your PR number succeeded. If it failed, read its log and retry once; if it still fails, record that and treat CodeRabbit as not reviewing.

   Agents MUST NOT post `@coderabbitai review` directly with their own GitHub App token; CodeRabbit ignores bot-authored review commands. The workflow is the human-identity bridge.

5. **Wait about 15 minutes from the request for CodeRabbit, then follow whichever case applies.** The wait ends at once when CodeRabbit replies with a rate-limit, quota or `Review skipped` notice, or the dispatched request still fails after its one retry. If you have nothing else to do while waiting, end your turn on the PR subscription from Phase 3 instead of sleeping in a loop (it expires after the MCP token lifetime, about 8 hours: list your subscriptions with `state: "any"` first; if it has expired, create a replacement with a new `idempotencyKey`, because the original key returns the expired record). Before ending the turn, make sure your single bounded fallback schedule is due at or after this wait's deadline: extend the existing one, or create one if none is active, and confirm it was accepted; only PR comment wakes of a live chat are verified so far, so still check the PR once when the wait ends and say if eventing did not wake you. If CodeRabbit has visibly started a review that is still in progress, let it finish, up to about 45 minutes in total. A CodeRabbit review is not required; requesting one and waiting is. See `.claude/rules/25-review-merge-gate.md`.
   - **A review arrived: it blocks merge until its feedback is resolved.** Read every CodeRabbit review comment, thread, and summary. Implement valid feedback, push fixes, and re-run the affected validation/CI checks. For feedback you believe is not applicable, explicitly review it, document the reason, and resolve the thread. Keep the `coderabbit-review` label on the PR so pushed fixes get incremental reviews, and give each one the same wait. You are done when no CodeRabbit feedback is unresolved and you independently agree the PR is ready. CodeRabbit not re-reviewing your fixes within the wait does not block.
   - **No review arrived: skip CodeRabbit and continue.** This covers silence after the wait, a `Review skipped` status (for example `bot user not eligible for review`), a rate-limit or quota notice, and a request workflow that still failed after its one retry. Record what you observed in the PR's "CodeRabbit Review Evidence" section. **Do NOT add `needs-human-review`, call `request_human_input`, or wait for a waiver because CodeRabbit is silent.**

   Do not re-trigger CodeRabbit in a loop (the one retry of a failed request run is not a re-trigger); request again only for a materially new ready state. A review that lands after you stopped waiting but before merge is binding. One that lands after merge goes through a follow-up PR.

6. **Once CI is green and the CodeRabbit step is complete** (its feedback resolved, or no review arrived within the wait), merge the PR. Only `SonarCloud Code Analysis` may be other than green, and only under an accepted exception: red under `finding incorrect`, or with no result under `never ran`. Green CI is not enough for SonarCloud, because its job only warns on a missing result: read the `SonarCloud on PR head` job summary on the final head and merge only if its verdict is `pass` or `pass-with-exception`, the latter meaning it accepted a `SonarCloud exception:` comment (staging reference, "SonarCloud exception"; for "never ran", re-run that job right before merging and merge only on that run). If it failed with `could not decide`, the job could not read the result: re-run that job, and merge only once it says `pass` or `pass-with-exception`. Then:

   ```
   gh pr merge <pr-number> --squash --delete-branch
   ```

7. **Clean up the worktree:**

   ```
   cd /workspaces/simple-agent-manager
   git worktree remove ../sam-<short-name>
   ```

8. **Pull main** to stay current:
   ```
   git pull origin main
   ```

### 7b. Post-Merge Monitoring (MANDATORY)

Merging to `main` does not deploy production. Production, like every installation, updates through its installation service to a daily release (`release.yml`, 06:00 UTC, tagging the newest `main` commit whose own CI succeeded), and Raphaël approves each production update. Deploy Production (`deploy.yml`) is a manual emergency path for a human: **never run it yourself.** What you monitor after a merge is the `main` CI run for your merge commit, because a red `main` CI keeps your change out of every release.

1. **Check for a pre-existing red `main`** before relying on yours:

   ```bash
   gh run list --workflow=ci.yml --branch=main --event=push --limit=5 --json databaseId,headSha,status,conclusion,createdAt
   ```

   If the last several runs have all failed, **alert the user immediately**: something systemic is blocking every release.

2. **Find and watch the CI run for your merge commit** to completion:

   ```bash
   gh pr view <pr-number> --json mergeCommit --jq .mergeCommit.oid
   gh run list --workflow=ci.yml --commit <merge-sha> --event=push --json databaseId,status,conclusion
   gh run view <run-id> --json status,conclusion
   ```

   The run can take a few seconds to appear after the merge: if the list is empty, check again about 30 seconds later. Record the merge SHA in `.do-state.md`. Wait with a durable subscription (`workflow_run.completed` / `check_suite.completed` on the full merge SHA), not a foreground watch.

3. **If `main` CI succeeds**: report that the change is merged with green `main` CI and will ship in the next release (the next 06:00 UTC `vYYYY.MM.DD` tag at or after the merge), once Raphaël approves that update on production's installation service. Do not describe it as live in production.

4. **If `main` CI FAILS**: This is critical. You MUST:
   - Immediately inspect the failure: `gh run view <run-id> --log-failed`
   - **Alert the user immediately** with the failing job, the specific reason, and whether the agent can fix it (code issue) or it needs human intervention (missing secret, permissions, external config)
   - If it's a code issue you introduced: fix it through a follow-up PR (never a direct commit to `main`) and monitor that merge's `main` CI
   - If it requires human intervention: **tell the user explicitly what action they need to take** and do NOT silently move on
   - A flaky failure blocks the release just the same: rerun it (`gh run rerun <run-id> --failed`) and report it if it repeats

5. **Check the next release.** After the next 06:00 UTC run, confirm a release carries your commit: take the newest tag from `gh release list --limit 3`, then `git fetch --tags && git merge-base --is-ancestor <merge-sha> <tag>`. If no new release was cut although `main` CI was green, alert the user: `release.yml` failed or found no green commit. If your task ends before that run, say which release is expected to carry the change instead of waiting a day for it.

> **Why this is mandatory**: On 2026-04-23, production deploys failed silently for 2 days due to a missing `GH_WEBHOOK_SECRET`, and 6+ changes accumulated undeployed with no one aware. With releases, the same silent failure is a red `main` CI: the release workflow tags only a commit whose own CI run succeeded, so a broken `main` quietly keeps every later change out of every installation's updates.

6. **Delete `.do-state.md`** — the workflow is complete.

---

## Guiding Principles

- **Autonomy**: Complete the entire flow without asking the user unless genuinely blocked.
- **Transparency**: Report progress at each phase transition.
- **Safety**: Push often, never force-push, never commit to main (except the task file).
- **Quality**: Every shortcut now is a bug later. Follow the rules.
- **Iteration**: Review feedback is not optional — address it all.
- **Release awareness**: A merged PR ships only in a release cut from green `main` CI. Monitor `main` CI.
