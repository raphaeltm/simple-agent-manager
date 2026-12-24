# SAM — Agent Supplement

> This file provides agent-specific context that supplements `CLAUDE.md`. Project structure, commands, deployment, architecture, and development guidelines live in `CLAUDE.md` — do not duplicate them here.

## Simplest Viable Solution

Always choose the smallest complete solution that meets the current need and stays easy to evolve. Prefer existing capabilities and standard interfaces; justify added components against current requirements. Future-proof through clear boundaries and reversible choices, not speculative infrastructure. Preserve security, correctness, reliability, and required validation. See [Constitution Principle X](.specify/memory/constitution.md#x-simplicity--clarity).

## Context Loading Policy

Use this file as a compact Codex routing layer. `CLAUDE.md` remains Claude Code's baseline and a shared reference for detailed repo guidance, but Codex should read targeted sections instead of loading it wholesale by default.

- Start with this file, then load the nearest path-specific `AGENTS.md` for the files you will edit. Open exact `CLAUDE.md` sections only when this file does not contain enough detail.
- Codex does not load `.claude/rules/` by itself. Before editing, open the nearest `AGENTS.md` for the directory you will change and read the rules its generated "Rules for this directory" section lists. `.claude/rules/00-rule-routing.md` indexes every path-scoped rule.
- Prefer Codex skills for large references: `$changelog`, `$api-reference`, `$env-reference`, `$doc-sync-validator`, `$task-completion-validator`, and domain specialists.
- Search narrowly before opening long task archives, specs, docs folders, or historical rules. Read the exact files needed for the current decision.
- Measure instruction surface with `pnpm quality:agent-context-budget` when changing Codex/Claude steering docs or a rule's `paths` scope; `--check` enforces the size ceilings, including the 32 KiB Codex project-doc cap on this file. For Codex, verify active instruction files from a target path with `codex --cd <path> ...` or session logs.
- Keep new standing guidance concise. If it needs examples, incidents, or long checklists, put those behind a path-scoped rule, skill, or reference file and link to it.
- For long `/do` work, keep `.do-state.md` and the PR body current so compaction does not erase phase, reviewer, or CodeRabbit state.
- Once you open a PR, subscribe to its events (`create_project_event_subscription`: `source: github`, `subjectType: pull_request`, `subjectId: <PR number>`) so Codex, CodeRabbit and human reviews/comments reach you; address or reply to every finding before merge.

Route common questions to the smallest durable source first:

| Need                                               | Load first                                                             | Avoid                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------- |
| Recent implementation history                      | `$changelog`, then `git log --oneline -20`                             | Long history in startup docs          |
| API routes or HTTP contracts                       | `$api-reference`, then exact files under `apps/api/`                   | Reading the whole API tree            |
| Environment variables or secrets                   | `$env-reference` and `apps/api/.env.example`                           | Scanning deploy docs first            |
| UI behavior or layout                              | Nearest app/package `AGENTS.md` and the rules it lists                 | Loading API/DO incident rules         |
| Durable Object, D1, KV, R2, or Cloudflare behavior | `apps/api/AGENTS.md`, the rules it lists, and `$cloudflare-specialist` | Generic root troubleshooting          |
| Active work state                                  | Current task file, `.do-state.md`, and PR body                         | Reconstructing from full chat history |

Do not raise `project_doc_max_bytes` to hide instruction bloat unless Raphaël explicitly asks for that. Split or route guidance instead.

## Agent Configuration Cross-Reference

| What                 | Claude Code Location                                      | Codex Location                                     |
| -------------------- | --------------------------------------------------------- | -------------------------------------------------- |
| Project instructions | `CLAUDE.md`                                               | `AGENTS.md` (this file)                            |
| Modular rules        | `.claude/rules/*.md` (path-scoped by `paths` frontmatter) | Same files (shared)                                |
| Subagents / skills   | `.claude/agents/*/`                                       | `.agents/skills/*/SKILL.md` + `agents/openai.yaml` |
| Reference skills     | `.claude/skills/*/SKILL.md`                               | `.agents/skills/*/SKILL.md`                        |
| Slash commands       | `.claude/commands/*.md`                                   | `.codex/prompts/*.md`                              |
| Project config       | `.claude/settings.json`                                   | `.codex/config.toml`                               |
| Constitution         | `.specify/memory/constitution.md`                         | Same file                                          |
| Feature specs        | `specs/`                                                  | Same directory                                     |

## Skills

Skills are invoked with `$skill-name` (Codex) or dispatched as subagents (Claude Code). Available in `.agents/skills/`:

### Review / Specialist Skills

- `$cloudflare-specialist` — D1, KV, R2, wrangler config review
- `$constitution-validator` — No hardcoded values compliance
- `$doc-sync-validator` — Documentation matches code
- `$env-validator` — GH* vs GITHUB* consistency
- `$go-specialist` — Go code review (agent processes, WebSocket, JWT)
- `$security-auditor` — Credential safety, OWASP, JWT
- `$task-completion-validator` — Planned vs actual work validation (mandatory before archive)
- `$test-engineer` — Test generation and TDD compliance
- `$ui-ux-specialist` — Mobile-first UI, Playwright verification

### Reference Skills

- `$api-reference` — Full API endpoint reference
- `$changelog` — Recent feature changes and history
- `$env-reference` — Full environment variable reference

### Task Execution

- `$do` — End-to-end task executor: research → plan → implement (draft PR) → validate → mark ready → review, staging, CI and CodeRabbit in parallel → merge
- `$workflow` — Multi-step workflow orchestration with foreground polling

## Operational Guardrails

These are Codex-facing reminders for recurring SAM workflow failures. The durable source of truth remains `CLAUDE.md`, `.claude/rules/*.md`, and the rules each directory's `AGENTS.md` lists for the code being changed.

| Situation                                                                                                  | Do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Starting SAM-managed work                                                                                  | Call the SAM MCP `get_instructions` tool first and apply returned knowledge and policy directives.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Debugging a live issue Raphaël is seeing                                                                   | Inspect production evidence first unless the issue is explicitly about staging or a branch verification. Use staging for PR validation and new-change verification.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| User corrects a production/UI diagnosis                                                                    | Preserve the exact symptom the user observed, separate evidence from inference, and investigate UI/client-state artifacts when backend records disagree.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Debugging staging or deployment behavior                                                                   | Query Cloudflare state/logs before guessing or redeploying. Staging deploys are slow; CF API checks are fast.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Planning unusually costly staging tests                                                                    | Estimate the incremental bill or a conservative upper bound and check with Raphaël before repeated, concurrent, or long-running Container/VM tests. Keep routine verification bounded and clean up promptly. See `.claude/rules/13-staging-verification.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| User/smoke user has no personal cloud credential; stuck at cloud-onboarding wizard; zero active workspaces | NOT a blocker. A personal user cloud credential is NOT required — SAM can provision through the effective project → user → platform/installation compute credential path, including enabled platform Hetzner credentials (`platform_credentials`, `credential_type='cloud-provider'`, `is_enabled=1`). Never report a missing-personal-cloud-credential provisioning or staging-verification blocker; verify the effective project/platform credentials in D1 and provision via that path.                                                                                                                                                                                                                                                                                                                                 |
| User asks for "subtasks"                                                                                   | Use SAM `dispatch_task` for visible delegated work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| User asks for "local subagents"                                                                            | Use local Claude/Codex subagents for in-session critique, review, or reasoning, not SAM-dispatched tasks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| User asks for PR status, PR history, task status, a liveness check, or investigation only                  | Treat it as read-only by default. Use SAM MCP, GitHub, and local evidence in the current session. Do not create task files, branches, commits, PRs, or dispatched SAM subtasks unless the user asks for code/config changes, durable artifacts, or delegation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Dispatching a SAM task                                                                                     | Verify the task started, the title matches, the requested profile/agent is observable, and critical constraints such as `/do`, branch, `draft PR`, or `do not merge` survived. Do not start dispatched task descriptions with `/do` or any slash command; write prose such as `Execute this task using the /do skill.` so Codex does not reject the prompt before SAM bootstrap instructions are processed.                                                                                                                                                                                                                                                                                                                                                                                                                |
| Sizing a dispatched SAM task (`resourceRequirements` / `vmSize`)                                           | Prefer omitting sizing so the pool packs the task onto an existing node. Otherwise look for prior signals (previous task notes, observed OOM kills, comparable tasks), cite the source, and cap at 2 vCPU and a 4 GB machine (`minMemoryGb` at most 3, because the 1 GB host reserve is subtracted before matching) unless an OOM was observed at that size for the same kind of work. See `.claude/rules/09-task-tracking.md`.                                                                                                                                                                                                                                                                                                                                                                                            |
| Retrying or redispatching after a failed SAM task                                                          | First inspect the failed task/session and check for active duplicate work with the same prompt, output branch, branch, or title. Do not blindly submit the same prompt again after no-workspace/startup failures or transient provider failures.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Reviewing previous sessions or conversation history                                                        | Search tools keep long normal multi-word queries searchable by matching retained terms separately, while generous byte/term guardrails disclose any trimming through `queryTruncated`, the effective `query`, and `queryLimits`. Refine a truncated query when exact coverage matters; see `.claude/rules/09-task-tracking.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Draft PR / do-not-merge request                                                                            | Preserve the constraint in task state and PR wording. Stop at the draft/open PR unless Raphaël later authorizes readiness or merge.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| CodeRabbit review gate                                                                                     | Always request it by hand: add the `coderabbit-review` label and dispatch `gh workflow run coderabbit-bot-review.yml --ref main -f pr_number=<pr-number>` (the label alone triggers nothing), then confirm the run for your PR succeeded with `gh run list --workflow coderabbit-bot-review.yml --limit 3` (each run's title names its PR); never post `@coderabbitai review` with an agent token. Request it when the PR is marked ready, in parallel with CI, reviewers and staging. Wait about 15 minutes, ending at once on a skip, rate-limit or quota reply; never re-trigger in a loop. A review that arrives blocks merge until resolved; if none arrives (silence, `Review skipped`, rate limit), record that and continue without `needs-human-review` or a waiver. See `.claude/rules/25-review-merge-gate.md`. |
| Deployment setup/config changes                                                                            | Installation keys are created once into the API Worker (`scripts/deploy/installation-keys.ts`), never in Pulumi or CI. Do not add manual GitHub Environment prerequisites for keys or values SAM can create itself.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Profile/default-profile work                                                                               | Fresh installs should not seed multiple provider-specific built-in agent profiles. Prefer a setup wizard, templates, or at most one conversational default so users learn profiles intentionally instead of inheriting clutter.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Security review or scanner finding about workspace containers                                              | The node VM, not the devcontainer, is the security boundary, and each node belongs to one user. Nested containers (privileged Docker-in-Docker) are a product requirement, so never "fix" a finding by stripping repository devcontainer settings. See `packages/vm-agent/AGENTS.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Verification screenshots, recordings or other evidence files                                               | Never commit them. Upload to the SAM project Library (`upload_to_library`, `/pr-evidence/<pr-number>/`) and link the Library preview from the PR; keep scratch copies in `.tmp/`. `pnpm quality:large-binaries` blocks large binaries outside its allowlist. See `.claude/rules/17-ui-visual-testing.md`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Incidental bug found                                                                                       | If it is not blocking and not a small adjacent fix, file a backlog task with reproduction/evidence and continue the assigned work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## Prompts

Workflow prompts in `.codex/prompts/` (Codex) and `.claude/commands/` (Claude Code):

- `do` — End-to-end task execution (7-phase workflow)
- `workflow` — Multi-step workflow orchestration
- `speckit.specify` — Create/update feature spec
- `speckit.clarify` — Identify underspecified areas
- `speckit.plan` — Create implementation plan
- `speckit.tasks` — Generate task list from plan
- `speckit.taskstoissues` — Convert tasks to GitHub issues
- `speckit.implement` — Execute implementation plan
- `speckit.analyze` — Cross-artifact consistency analysis
- `speckit.checklist` — Generate custom checklist
- `speckit.constitution` — Constitution management

## Durable Object Patterns

Per-project data (chat sessions, messages, activity events, and canonical `project_event_*` event-subscription records) is stored in a `ProjectData` Durable Object with embedded SQLite:

- **Access**: `env.PROJECT_DATA.idFromName(projectId)` → deterministic DO stub
- **Service layer**: `packages/project-data/src/client/project-data.ts` — typed wrapper for all DO RPC calls
- **DO class**: `packages/project-data/src/do/` — Durable Object implementation split by concern; constructor/migrations are under this directory
- **Migrations**: `packages/project-data/src/do/migrations.ts` — append-only, tracked in `migrations` table
- **WebSocket**: Hibernatable WebSockets for real-time event streaming
- **D1 sync**: `scheduleSummarySync()` debounces summary updates to D1
- **Architecture docs**: `apps/www/src/content/docs/docs/architecture/overview.md`

## CLI Package Quality

`packages/cli` is a user-facing Go package. Codex and Claude Code agents must follow `.claude/rules/36-cli-quality.md` for every CLI change: keep command parsing simple, inject external boundaries, address SonarCloud findings, generate Go coverage, and write scenario-driven tests that verify command behavior, API payloads, runner checks, and secret redaction.

## Active Technologies

- TypeScript 5.x (Worker/Web), Go 1.26.12+ (VM Agent + CLI toolchain)
- Hono (API framework), Drizzle ORM (D1), React 19 + Vite (Web)
- Cloudflare Workers SDK (Durable Objects, D1, KV, R2)
- Tailwind CSS v4 (Web), Astro + Starlight (Marketing site)
- @mastra/core (AI agent orchestration), workers-ai-provider (Workers AI bridge)

<!-- BEGIN GENERATED RULE INDEX (pnpm quality:agent-context-budget --write) -->

## Rules

Codex does not load `.claude/rules/` by itself. Two steps before you edit:

1. Path-scoped rules: in a SAM session the hook `.codex/hooks/rule-context.mjs` adds the
   rules for the files a command or patch touches. Elsewhere, or if none arrive, open the
   `AGENTS.md` nearest the files you will change and read the rules its "Rules for this
   directory" section lists. `.claude/rules/00-rule-routing.md` indexes every one.
2. The rules below apply to all work. Claude Code has them in context at launch. Read
   the ones that bear on your task.

- `.claude/rules/01-doc-sync.md`: Documentation Sync & Code Integrity
- `.claude/rules/02-quality-gates.md`: Quality Gates
- `.claude/rules/03-constitution.md`: Constitution Validation
- `.claude/rules/05-preflight.md`: Agent Preflight Behavior
- `.claude/rules/06-technical-patterns.md`: General Technical Patterns
- `.claude/rules/07-env-and-urls.md`: Environment Variables & URL Construction
- `.claude/rules/08-architecture.md`: Architecture & Business Logic
- `.claude/rules/09-task-tracking.md`: Task Tracking System
- `.claude/rules/10-e2e-verification.md`: End-to-End Capability Verification
- `.claude/rules/11-fail-fast-patterns.md`: Fail-Fast Patterns (Constitution Principle XIII)
- `.claude/rules/13-staging-verification.md`: Staging Deployment and Live Verification
- `.claude/rules/14-do-workflow-persistence.md`: /do Workflow State Persistence (Anti-Compaction)
- `.claude/rules/18-file-size-limits.md`: File Size Limits
- `.claude/rules/19-external-service-integration.md`: External Service Integration Review
- `.claude/rules/20-cross-origin-cors.md`: Cross-Origin Browser Requests Require Automated CORS
- `.claude/rules/21-timeout-merge-guard.md`: Timeout Merge Guard
- `.claude/rules/22-infrastructure-merge-gate.md`: Infrastructure Items Are Merge-Blocking
- `.claude/rules/23-cross-boundary-contract-tests.md`: Cross-Boundary Contract Tests
- `.claude/rules/25-review-merge-gate.md`: Merge-Blocking Review Gate
- `.claude/rules/28-credential-resolution-fallback-tests.md`: Credential Resolution, Fallback, and Rotation Safety Tests
- `.claude/rules/29-local-first-debugging.md`: Local-First Prototyping and Log-Driven Debugging
- `.claude/rules/30-never-ship-broken-features.md`: Never Ship Broken Features (ABSOLUTE RULE)
- `.claude/rules/33-staging-feature-validation.md`: Staging Feature Validation Methodology
- `.claude/rules/35-vertical-slice-testing.md`: Vertical Slice Testing
- `.claude/rules/38-agent-feedback-and-memory.md`: Agent Feedback, Memory, and Idea Hygiene
- `.claude/rules/39-debug-before-redesign.md`: Debug Before Redesign (Mandatory)
- `.claude/rules/41-credential-snapshot-resilience.md`: Credential Snapshot/Resolution Must Tolerate a Single Bad Row
- `.claude/rules/42-no-untracked-degrading-placeholders.md`: No Untracked Behavior-Degrading Placeholders
- `.claude/rules/59-understand-before-adding.md`: Understand the System Before Adding to It
- `.claude/rules/60-request-io-and-bundle-budgets.md`: Request I/O and Client Bundle Budgets
- `.claude/rules/62-tests-must-observe-the-real-trigger.md`: A Test Must Reach the Feature the Way Production Does
- `.claude/rules/74-proxy-signals-must-match-the-condition.md`: A Gate Must Key On Its Condition, Not On A Signal That Merely Correlates
- `.claude/rules/76-cost-decisions-must-query-billed-metrics.md`: Cost Decisions Must Query Billed Metrics
- `.claude/rules/81-work-bounds-must-state-throughput.md`: A Work Bound Must State Its Throughput at the Outer Probable Limit

<!-- END GENERATED RULE INDEX -->
