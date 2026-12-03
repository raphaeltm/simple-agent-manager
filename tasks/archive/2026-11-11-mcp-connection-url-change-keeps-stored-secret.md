# MCP connection URL change keeps the stored secret

## Problem

`updateMcpConnection` (`apps/api/src/services/mcp-connections.ts`, the `input.url !== undefined`
branch) re-encrypts a new URL but keeps the stored bearer token and sealed headers unless the
caller also sends `token`/`headers`. Anyone allowed to PATCH a connection can therefore point it at
a host they control and have the next agent run send the stored secret there, without ever being
able to read the secret. For project connections that includes project members who did not add
the secret (`requireProjectRuntimeAuthorization`), and an agent sign-in session acting as the
target user.

## Context

Found 2026-11-11 while enumerating lasting-access paths for agent sign-in sessions (PR #2649,
task `01M75A21P5H2T3VXANW3GK8JX2`). Pre-existing; not introduced by that PR.

## Acceptance Criteria

- [x] Changing a connection's URL host without supplying a new token (bearer) or new secret
      headers clears the stored secret or is refused with a clear 400.
- [x] Same-host URL edits (path changes) keep working without re-entering the secret, or the
      choice is documented.
- [x] Real-SQL tests: host change without token is refused/cleared; same-host change keeps
      the secret; owner-path control; a project member cannot redirect another member's secret.

## Research and decision (2026-12-01)

Confirmed on main `2d519b32b`: URL updates retain bearer and header secrets. Project writes now
require `secret:write` (owner/admin), so the original broad-member claim is stale; a permitted
admin can still redirect a connection created by another member.

Reject origin changes with 400 unless all retained secrets are supplied again or removed.
Rejecting preserves the working connection and makes the required recovery explicit; clearing
would silently break it. Same-origin path/query changes preserve secrets; WHATWG normalization
makes host case and HTTPS default port equivalent. Compare the canonical `urlHost` stored by
`validateMcpConnectionUrl`. Preserve the existing optimistic concurrency fence so stale writes
cannot compose a new host with a concurrent secret update.

Flow: `McpServerForm` → `toUpdateRequest` → personal/project PATCH → `updateMcpConnection` →
D1 encrypted row → `resolveMcpServersForSession` → VM/Instant startup configuration.
No extra reads, dependencies, migrations, or settings. UI alternatives: inline helper (chosen,
smallest); dynamic warning (duplicate client origin logic); confirmation modal (extra friction).
Existing real-SQL route harness exercises real project authorization and persistence.

## Implementation and verification

- [x] Add real-SQL HTTP attacks for retained bearer, omitted headers, partial headers,
      authentication removal with retained headers, scheme and port changes, admin redirect.
- [x] Assert whole-row immutability on refusal and owner/same-origin success.
- [x] Verify same-origin stored secrets reach the real session resolver.
- [x] Require explicit replacement/removal on origin changes in the shared service.
- [x] Explain secret re-entry in the real edit form and user MCP guide.
- [x] Delete the origin guard once, verify attack cases red and controls green, restore.
- [x] Local mobile/desktop screenshots and quality review.
- [x] Full local quality checks and independent specialist review.
- [ ] Live staging UI/API verification and cleanup.
- [ ] Archive task, merge after gates, monitor production deploy and minimal production check.

## Post-mortem

What broke: permitted connection editors could redirect stored authentication without reading it.
Root cause: PATCH treated URL and authentication fields independently, keeping stored secrets
across destination changes. Original implementation predates PR #2649; still present on main.
Class: write-only credential reuse across a changed destination boundary.
Why missed: tests covered secret preservation and authorization independently, not their composition.
Process fix: real-SQL HTTP attacks assert unchanged persisted rows and downstream same-origin
resolution, with guard-deletion discrimination under rules 28 and 62.

Mutation evidence: temporarily replaced origin comparison with `if (false)`, then restored
in a finally block. Eight attacks failed, five controls passed, 24 existing cases skipped.
Focused regression run after restoration: 96/96 pass. Lint (23 tasks), typecheck (38 tasks),
build (19 tasks) passed. Full tests retrying at concurrency two after unrelated DigitalOcean
contract flake (focused rerun 15/15 pass). Local edit screenshots reviewed on mobile/desktop;
helper text wraps without overlap or clipping. Independent security/Cloudflare and test/completion
reviewers passed (each independently ran route suite 37/37). UI review pending screenshot attestation.

Release scope update from dispatching coordinator (2026-12-01, SAM event
`1b877e9c-82cc-42c5-82b6-4514c91f3136`): production verification is read-only.
Confirm deployed Worker version includes the merge commit and inspect postdeploy MCP-route
error logs; do not authenticate to production or create production fixture rows.

SonarCloud flagged cognitive complexity in the update function; extracted the identical
origin guard into `assertMcpOriginSecretsReplaced`. Independent security review confirmed
equivalence. Focused tests remain 96/96; bypassing the extracted helper again yields eight
attack failures and five passing controls. Final candidate supersedes the first staging build.
All 20 local visual scenarios plus two light-theme edit checks pass.

Full-suite retry passed: 41/41 Turbo tasks successful; API 1,214 test files passed,
four skipped, 18,893 tests passed and eight skipped. Staging and release verification remain
merge-blocking gates recorded in the PR; archive contains the implementation/post-mortem.
