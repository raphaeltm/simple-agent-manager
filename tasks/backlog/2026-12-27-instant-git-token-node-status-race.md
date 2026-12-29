# Instant clone fails when the first node heartbeat lands during the git-token request

## Problem

An Instant chat can fail at start with `standalone git clone failed ... could not read Username`.
The VM agent asks `POST /api/workspaces/:id/git-token` for clone credentials. The route takes a
workspace callback identity snapshot, then re-checks it (`assertWorkspaceCallbackIdentityCurrent`)
before returning the token. The node's first heartbeat moves the node from `creating` to `running`.
If that write lands between the two reads, the re-check sees a changed node status, logs
`workspace_callback.incarnation_changed` and answers 410. The agent then clones without a token
(`standaloneCloneSpec` proceeds without one) and the clone fails.

Node status `creating` -> `running` is a normal lifecycle step of the same incarnation, not a new
runtime, so it should not count as an identity change.

## Context

Found on staging2 on 2026-12-27 at 12:02:05Z during PR #3304 staging verification
(workspace 01MAVP23J9C930QCFHF2NEKGXK, node 01MAVP23DAGDVV8NY69YS49NXZ). The logged snapshot
differed only in `expectedNodeStatus: creating` vs `currentNodeStatus: running`. The same event
appears on staging2 at 2026-12-27T05:21:58Z, 2026-12-26T21:35:16Z and 2026-12-26T06:42:57Z,
before PR #3304 was deployed there, so it predates that PR.

`2026-12-23-instant-session-artifacts-clone-auth` was merged into this file on 2026-12-28. It recorded
the same clone error on staging2 for an Artifacts-backed project (`test-project`), started with
`POST /api/projects/:projectId/sessions/start`:

- 2026-12-23, verifying PR #3244: task `01MAHYJBSRQ5MBXRNRQBK6BQ4C`. No git-token status was recorded.
- 2026-12-26, verifying PR #3286: task `01MARHCZ16ZVJC9QVMWZ5EEBAP`. The container's only git-token
  request, 3.4 seconds after the start, was answered 410. A second session 50 seconds later worked.

That this race caused those two failures is inferred from the 410 and the timing, not reproduced. If an
Artifacts project still fails to clone once this is fixed, look for a second cause.

Seen again on staging2 at 2026-12-29T04:39:45Z while testing PR #3348 (which does not change this path):
`workspace_callback.incarnation_changed`, node `creating` -> `running`, git-token answered 410, and the
chat failed to start.

Code: `apps/api/src/routes/workspaces/runtime-git-token.ts`,
`apps/api/src/services/workspace-callback-identity.ts`,
`packages/vm-agent/internal/server/standalone_workspace.go` (`standaloneCloneSpec`).

## Acceptance Criteria

- [ ] A node status change within the same incarnation (`creating` -> `running`) does not make
      git-token answer 410; a real change of incarnation (new node, new generation, terminal status)
      still does.
- [ ] Test through the real route on a real SQL engine: the heartbeat write lands between the
      snapshot and the re-check (controlled ordering, rule 62), and the token is returned.
- [ ] Control: a terminal node status in the same window is still refused.
- [ ] Consider whether the standalone clone should fail with a clear "could not get clone
      credentials" error instead of trying an anonymous clone after a 410.
- [ ] An Instant session on an Artifacts-backed project clones and starts the agent on staging, and a
      regression test covers the Instant clone credentials for an Artifacts remote.
- [ ] Staging logs confirm that this race caused the Artifacts clone failures, or name the other cause.
