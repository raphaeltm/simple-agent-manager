---
name: do
description: 'End-to-end autonomous task executor. Takes a task description and handles the full lifecycle: research, plan, implement, review with specialist skills, best-effort CodeRabbit review, and merge via PR. Use when given a task to execute end-to-end.'
---

# End-to-End Task Executor

Read the full workflow from `.claude/commands/do.md` and execute it. Use `.claude/rules/00-rule-routing.md` and the nearest `AGENTS.md` to find the rules for the changed paths, and read them before editing.

In a SAM session, run every `gh` command below through `exec_with_secrets` with
`github: { access: "read" }`, or `"write"` plus an `idempotencyKey` for a change, and
`cwd` set to your worktree (`CLAUDE.md`, "Git Workflow"). The shell has no GitHub token.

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

Never use `[skip ci]`, `[ci skip]`, `[skip actions]`, `[no ci]`, `[actions skip]` or `skip-checks: true` in commit messages, PR titles or bodies: squash merges can inherit them and silently skip main CI, which keeps the change out of every release.

## Quick Summary

1. **Research** — understand the request, search the codebase, read related docs and apply `.claude/rules/05-preflight.md` before design. Model stateful changes and run TLC for risky interleavings as directed in Phase 1.
   - If the user explicitly asks for local subagent critique before implementation, gather bounded local subagent reviews and reconcile them before editing.
2. **Task file** — create in `tasks/backlog/`, commit to main
3. **Worktree** — create feature branch and worktree
4. **Implement** — follow checklist, push frequently, run quality checks. After the first push open the PR as a draft (`gh pr create --draft`); draft PRs run only quick CI checks. **For UI changes**: run mandatory Playwright visual audit with mock data on mobile + desktop viewports (see `.claude/rules/17-ui-visual-testing.md`)
5. **Validate** — full quality suite: lint, typecheck, test, build. As soon as the candidate is complete, mark the PR ready (`gh pr ready <pr-number>`), which starts the full CI suite, and request CodeRabbit at the same moment; reviews and staging then run in parallel with CI and CodeRabbit
6. **Review** — invoke local specialist skills / local subagents ($go-specialist, $cloudflare-specialist, etc.)
7. **Proof** — check Secret Scan before reserving. If it selects CI proof, verify each named job passed in this ready run and skip the staging turn. Reuse a recording only for subsequent docs, tests or notes accepted by the check. Otherwise record an annotated MP4 of the live run, including backend-only fixes. Follow `scripts/quality/staging-video.md` to verify and attach the Library copy before merge. For deployment, read the available installations, domains, service origins and smoke authentication from `scripts/deploy/staging-services.json`. Follow `.agent-instructions/reference/rules/13-staging-verification-full.md`: status all available queues, reserve, deploy with `--wait`, smoke as the intended test account, perform live checks, clean up, release. Every service call needs a fresh workload identity for its service origin; smoke uses its configured token or workload-identity mode. Respect queue turns and owner restrictions. If SAM wakes are unavailable, tell the coordinator a timer is needed. A new Durable Object migration must use staging2 and be intended for merge; see the full reference before deploying. **Use `$CF_TOKEN` to query D1/KV/DNS directly** (see `.claude/rules/32-cf-api-debugging.md`) to verify migrations, data state, and feature flags — this is faster and more precise than UI-based checks. Then verify changed behavior end-to-end via Playwright. **For infrastructure changes** (cloud-init, VM agent, DNS, TLS, scripts/deploy): MUST provision a real VM and verify heartbeat arrives.
8. **PR** — the PR is already ready from step 5 (create it now if not, not as a draft). Wait for the full CI run on the ready PR (the required `Durable Object Workers` check reports only after every job finished). CodeRabbit is requested by hand when the PR is marked ready, through the trusted GitHub Action: add the `coderabbit-review` label with `gh pr edit <pr-number> --add-label coderabbit-review` and always run `gh workflow run coderabbit-bot-review.yml --ref main -f pr_number=<pr-number>` (the label alone triggers nothing). Confirm the run for your PR succeeded with `gh run list --workflow coderabbit-bot-review.yml --limit 3` (each run's title names its PR); if it failed, read its log and retry once before treating CodeRabbit as not reviewing. Do not post `@coderabbitai review` directly with an agent token. Then wait about 15 minutes from the request, ending at once on a `Review skipped`, rate-limit or quota reply. A CodeRabbit review is not required, but one that arrives blocks merge: implement or resolve every finding with a reason, and give incremental reviews after pushed fixes the same wait. If no review arrives (silence, `Review skipped`, rate limit), record that in the PR's CodeRabbit Review Evidence and continue. Do not re-trigger in a loop, and never add `needs-human-review` or wait for a waiver because CodeRabbit is silent (see `.claude/rules/25-review-merge-gate.md`). If the user requested draft PR / do-not-merge, do not mark it ready; get the full suite with `gh workflow run ci.yml --ref <branch>`, stop at the draft PR and do not merge.
9. **Cleanup** — remove worktree, pull main

## ⚠️ Anti-Compaction: State File

Long `/do` runs lose context to compaction. You MUST maintain `.do-state.md` (local-only, snapshot-visible; never commit) as external memory. Re-read it before every phase. See `.claude/rules/14-do-workflow-persistence.md`.

Keep the file untracked and not Git-ignored. `.tmp/` does not survive sleep; keep
scripts and notes needed after a wake in `~/keep`, without credentials. Saves have
size and retention limits and can fail; maintain the task and PR as durable records.
