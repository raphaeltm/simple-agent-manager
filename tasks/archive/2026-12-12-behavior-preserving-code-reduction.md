# Reduce code while preserving SAM behavior

> **Archived 2026-12-28 (weekly reconciliation):** shipped in parts. The umbrella PR #3175 was
> closed on 2026-12-26 after its work was split into PRs between #3219 and #3243. All of those
> merged, with green `main` CI. The open staging box and "do not merge" applied to #3175, which
> never merged, so the box stays open.

Requested implementation of the [optimization audit](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/ideas/01M9NRFEHE40E4BCEZ6TPRB5EB) against 472c847c7. Keep the PR open and unmerged. Use staging 1 only.

## Preflight

Cross-component, business logic, UI and security-sensitive refactoring. No change planned to public interfaces, configuration, migration history, security boundaries, pricing or documented behavior. Prefer existing typed handlers and validation functions. Keep explicit differences in error order, identity, authorization, retries and defaults.

- CLI commands in internal/cli → authenticatedClientWithConfig → ResolveProject → existing REST requests. Preserve status fallback, precedence, output and exit codes.
- Web chat/profile components → hooks → web API clients → API routes. Confirm private callers, browser entry points and test imports before removing code. Retain the endpoints.
- API routes/mcp/index.ts → tool-handler-table.ts → handlers → operations and ProjectData. Keep special arguments, access checks, status codes and auto-link scope intact.
- ProjectData message-batch.ts → canonical tool path or stream staging → durable rows and broadcasts. Retain ordering and stream splits.
- Provider metadata → cloud-init validation → VM bootstrap → authenticated server. Preserve serialized values, error text and wire formats. Do not remove runtime guards.
- Compute usage records workspace intervals. Billing uses node-level accounting. Leave live accounting and cleanup intact.

## Checks

- [x] Verify remote, pinned Go and frozen pnpm dependencies. Build workspace packages.
- [x] Simplify CLI and VM code with race tests and CLI coverage.
- [x] Consolidate package validation, metadata and data lookup paths with parity tests.
- [x] Remove disconnected web and API implementations, keeping coverage on live paths.
- [x] Simplify live web state, routes and dispatch. Run affected type, lint, test and browser checks.
- [x] Push the candidate and address the first four findings from Fable 5.2.
- [x] Fable approved dfc51fa84 with no outstanding findings before [PR #3116](https://github.com/raphaeltm/simple-agent-manager/pull/3116) opened.
- [ ] Verify on staging 1 and report limitations. Do not merge.

## Candidate and evidence

- CLI project resolution is shared across 24 commands. Status retains its separate fallback. Race tests passed, including the VM agent. The new CLI helper has 100% statement coverage.
- Compared old and new cloud-init validation results including exact errors across 2,739 cases. Independent review checked 6,648 input sets. Cloud-init, providers and operations passed 293, 962 and 64 tests respectively.
- Compared all 23 event RPC signatures in both directions. All seven default inputs are retained. The API handler table gained 20 direct mappings with no change to the auto-link list. Kept separate SQL visibility predicates on HTTP and MCP linked ideas.
- Removed 21 private web files and 22 unused client functions. Exercised live composer, account, profile, context, workspace file and diff interactions with local browser fixtures. Shared test data preserves distinct scenarios.
- Removed unused workspace-hour reports and migrated boundary cases to the active node calculations, including a shared-node SQLite test. The live ownership tests now distinguish a real owner, another owner and an absent workspace.
- All 23 lint jobs passed. The node-pool scanner saw removed files in the Git index during the first broad run. All 86 tests passed after staging deletions.
- Preserved public package entry points, database migrations, live authorization, retry budgets and cleanup paths. The audit also identifies possible redesigns of agent and audio lifecycles, storage maintenance and provider retries. These have distinct ownership, timing or failure semantics, so they are excluded from this behavior-preserving pass.

## Review follow-up

- At 2e4125efd the complete web suite passed 5,582 tests and the API suite passed 19,174 with eight skips. An additional 114 Workers tests and 1,757 quality tests passed.
- Compared old and new chat output on 12,000 generated histories, tool-result pairing on 5,000 inputs and session reducer behavior on 160,000 events. All matched.
- Fable confirmed the 23 event methods and seven defaults. Its independent CLI and bootstrap comparisons matched across 10,584 and 1,350 cases respectively.
- Removed the uncalled historical CPU fallback after checking all five callers. The replacement accounting test replays a workspace booking after hardware changes and checks metered node hours separately. All 64 focused tests passed.
- Added real WebSocket and terminal checks for missing and invalid session IDs, plus authentication, missing-path and success checks for all four file reads. Both new tests passed three times with the race detector.
- Corrected three prototype guidance references to the retired VM card. Agent instruction and skill reference checks passed.
- Restored the extracted Agent Context components to the theme test. The negative control failed on hardcoded colors and all seven tests passed with the real code.
- The API rerun passed 19,173 tests with eight skipped after removing the vacuous test. The full VM agent race suite passed again.
- PR validation caught a stale website test looking for Scaleway sizes beside the location table. The test now checks the real declarations in both source files. All 66 website tests passed with coverage.
- After the first SonarCloud scan, simplified chat dispatch, session patches, shared VM file access and CLI upload/download handling. Added a CLI check that a rejected oversize download leaves no partial file or private output. The CLI race suite, 55 VM checks, 202 API tests and 461 web tests passed. Repeated both chat and reducer comparisons with identical results. Shared browser fixtures passed 75 checks with one viewport-specific skip. Repeat the staging deployment for these changes.
