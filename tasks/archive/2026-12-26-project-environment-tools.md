# Project environment tools

## Problem

Agents can manage profile variables but cannot store a non-secret setting shared by every chat in a project. Add project-scoped read/write MCP tools with the existing settings permissions.

## Research and preflight

Classes: business-logic-change, cross-component-change, public-surface-change, security-sensitive-change, docs-sync-change.

- REST `routes/projects/runtime-config.ts` uses secret:read / secret:write. The MCP actor must be the token user, and the project must be the token project.
- `services/project-runtime-env.ts` owns key syntax, value-byte/count limits and upserts. Extend this service with an atomic non-secret-only mode; do not duplicate it.
- There is no reserved-name denylist in REST (including PATH, LD_PRELOAD, BASH_ENV and SAM names). Preserve parity and state this in the PR.
- Shared operations live in packages/operations, with worker services supplied through operation ports. Every new surface remains a thin adapter.
- Data flow: MCP index -> tool-group-dispatch -> tool-handler-table -> shared operation -> runtime service -> project_runtime_env_vars -> getWorkspaceRuntimeAssets -> runtime-assets callback -> agent startup. Profile and skill overrides still win.
- Runtime values are read on agent startup; existing running processes keep their environment. Verify both profiles and the next-start contract with real tests.
- Related lessons: rules 28/51/63 require real SQLite, owner controls and deleted-predicate proof; rule 73 documents runtime asset injection loss on Instant, so verify the consumer rather than only storage.
- I/O is added only when these tools are called; no new startup/global middleware queries. Keep reads <=8 and mutations <=12 round trips.
- No new dependencies, storage schemas, configuration policy or deployment prerequisites.

## Checklist

- [x] Add grouped project environment read and write tools, token-bound scope and capability checks.
- [x] Extend existing service with atomic protection for secrets and secret-request provenance, including concurrent writes.
- [x] Reuse key/size/count limits; refuse secret creation with actionable guidance.
- [x] State effect timing and project-wide scope in descriptions and results.
- [x] Real SQLite tests for scope, secret safety, permissions and limits, each guard removed once.
- [x] Real MCP entry point through a newly created different-profile session’s resolved runtime assets; Go startup regression inspects an actual child environment.
- [x] Update public tool references and server instructions.
- [x] Lint, typecheck, tests, build and specialist reviews.
- [ ] Reserve staging; real chat writes, different-profile new chat sees value; remove resources; release staging; annotated Library MP4.
- [ ] Ready PR, CI and CodeRabbit request/wait, merge, main CI; no Deploy Production.

## Acceptance criteria

Agents can list names and secret flags, see only non-secret values, and set/remove only non-secret project variables. A racing secret write cannot be overwritten or deleted. Token user permissions match REST and no caller input selects a project. Values reach new chats with other profiles. Documentation explains next-start timing, overrides, and secure secret collection. All workflow gates and cleanup pass before merge.

## Local evidence

21 feature tests pass against SQLite, including real MCP routing and the different-profile runtime-assets consumer. All 13 guard mutations fail the intended tests: project list/delete scope, token project binding, capabilities, secret creation, secret flag/provenance on set/remove, secret response masking, key syntax, value-byte limit and atomic count limit. Controls stay green. No mutations retained.

## Review correction: removed variables at the next start

The docs review found that VM startup loaded `/etc/sam/project-env` before applying the live overlay. A removed key was absent from the overlay and survived from bootstrap. Startup now reads only platform values from `/etc/sam/env` when a live runtime-assets provider is present. Legacy startup without a provider still reads both files; Instant has no container bootstrap file. `TestProjectEnvRemovalAtNextAgentStartup` drives the real startup assembler, a Docker file boundary and an actual child process; before the fix only the live-overlay removal subtest fails, while the legacy control passes. This adjacent fix is required for the new tool’s next-start contract. The VM-agent content release changes; staging must use a fresh node, and existing busy nodes drain under the established release compatibility policy.

## Post-mortem for the adjacent startup defect

What broke: deleting a bootstrap-time variable did not remove it from fresh agents in the same VM container. Root cause: append-only live overlay replaced present keys but could not remove a key absent from the overlay. Why not caught: previous tests fed only overlay keys and bypassed the bootstrap read. Process fix: the new startup/child-process regression exercises both sources together, with an explicit legacy fallback control. No global instruction change is needed for this narrowly testable invariant.

## Final candidate validation

Root serial suite: 39/39 tasks; API 19,976 passed and 8 skipped tests. Root lint 22/22, typecheck 36/36 and build 18/18 pass. After merging current main, feature/MCP/Gemini/runtime-assets and task-lookup query-plan tests pass 533/533. ACP race suite passes with 84.5% package coverage. All specialist reviews passed or were addressed, including value/pointer Docker launcher controls.

Sonar identified two existing helper patterns newly visible after the required file splits: PATH-based Docker lookup and non-exclusive creation of a secret environment file in shared tmpfs. Docker reads now use the absolute installed executable, with explicit absolute test injection; secret files use exclusive 0600 CreateTemp with cleanup on write/close failure. The server environment-mode test injects the reader boundary instead of altering PATH; the ACP test still exercises a real executable boundary and actual child environment.

Archived after local completion review as required by /do. Staging, video and release gates remain explicitly pending above and block merge.
