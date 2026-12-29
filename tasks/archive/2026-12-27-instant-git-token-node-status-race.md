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

Code: `apps/api/src/routes/workspaces/runtime-git-token.ts`,
`apps/api/src/services/workspace-callback-identity.ts`,
`packages/vm-agent/internal/server/standalone_workspace.go` (`standaloneCloneSpec`).

## Fix

`sameWorkspaceCallbackIdentity` required the node's status not to have moved at all. A replaced runtime
has another node or another `callback_generation`, so a status that moved says nothing about that. The
comparison now accepts a node whose status moved, unless it moved to one that has ended or the node row
is gone. Local review found that two paths had relied on the old comparison to notice an ended node:
the last read before an agent key is returned (`assertProviderLimitCredentialPin`) and the token made
for a hibernate request (`mintWorkspaceCallbackTokenForNodeDelivery`). Both have tests now.

Four final writes had the same fault in SQL and now use the same rule
(`NODE_STATUS_ACCEPTS_CALLBACKS_SQL`): the workspace's ready and provisioning-failed reports
(`transitionWorkspaceFromCallback`), a task status report (`setTaskStatus`), a refreshed agent login
(`agent-credential-sync.ts`, which now also checks `callback_generation`) and an approved account for a
task that waits on a provider limit (`scopedPinPredicate`).

Left as they are, because they have their own identity type and refuse, never leak: the publish callbacks
(`routes/projects/_callback-auth.ts`) and the eviction report
(`routes/projects/workspace-eviction-callback.ts`). Both come from a workspace that has been working for
a while, so the first ready call cannot land inside them. A later status change still can.

## Decisions

- The clone still proceeds without a credential when the token request fails. Public repositories clone
  that way, and with the race gone a refusal means that the runtime has ended.

## Acceptance Criteria

- [x] A node status change within the same incarnation (`creating` -> `running`) does not make
      git-token answer 410; a real change of incarnation (new node, new generation, terminal status)
      still does.
- [x] Test through the real route on a real SQL engine: the node's ready write lands between the
      snapshot and the re-check (controlled ordering, rule 62), and the token is returned.
      `apps/api/tests/integration/workspace-callback-node-start-race.test.ts`; three of its cases fail
      on the previous code.
- [x] Control: a terminal node status in the same window is still refused.
- [x] Consider whether the standalone clone should fail with a clear "could not get clone
      credentials" error instead of trying an anonymous clone after a 410. Decided above.
- [x] A regression test covers the clone credentials for an Artifacts remote. The live Instant clone of
      an Artifacts project is in the pull request.
- [ ] Staging logs confirm that this race caused the two Artifacts clone failures, or name the other cause.
      Not met: no log from those starts names the race. The 410 and the timing fit it.
