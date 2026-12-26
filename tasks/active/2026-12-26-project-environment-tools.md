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
- [x] Real MCP entry point and new-session environment vertical slice.
- [x] Update public tool references and server instructions.
- [ ] Lint, typecheck, tests, build and specialist reviews.
- [ ] Reserve staging; real chat writes, different-profile new chat sees value; remove resources; release staging; annotated Library MP4.
- [ ] Ready PR, CI and CodeRabbit request/wait, merge, main CI; no Deploy Production.

## Acceptance criteria
Agents can list names and secret flags, see only non-secret values, and set/remove only non-secret project variables. A racing secret write cannot be overwritten or deleted. Token user permissions match REST and no caller input selects a project. Values reach new chats with other profiles. Documentation explains next-start timing, overrides, and secure secret collection. All workflow gates and cleanup pass before merge.

## Local evidence
21 feature tests pass against SQLite, including real MCP routing and the different-profile runtime-assets consumer. All 13 guard mutations fail the intended tests: project list/delete scope, token project binding, capabilities, secret creation, secret flag/provenance on set/remove, secret response masking, key syntax, value-byte limit and atomic count limit. Controls stay green. No mutations retained.
