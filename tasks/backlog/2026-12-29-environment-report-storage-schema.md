# Store environment reports through canonical observability

## Problem and evidence

`handleReportEnvironmentIssue` (`apps/api/src/routes/mcp/workspace-tools-direct.ts`)
inserts into `errors`. Applying every shipped observability migration to SQLite leaves
`platform_errors`, with no `errors` table; the handler's INSERT fails before storage.
Reproduced locally on 2026-12-29. This is separate from restore and notification, so it
is tracked rather than included in that repair. SAM idea: `01MB0VQZA9R1XVA532HVT1M0E4`.

The historical production report failure lacks a retained diagnostic; this reproduction
identifies an unconditional code/schema mismatch, not a recovered historical log.

## Acceptance

- [ ] Execute with `/do`; use the existing observability persistence helper and valid
      source/level mapping, preserving severity and verified session/workspace/task attribution.
- [ ] Keep bounded, sanitized diagnostics; do not claim a report was logged or stored when it was not.
- [ ] Real MCP route test applies shipped observability migrations and queries the stored report.
- [ ] Missing-binding and refused-write controls return a truthful failed status.
- [ ] Verify on staging with sanitized evidence and clean up.
