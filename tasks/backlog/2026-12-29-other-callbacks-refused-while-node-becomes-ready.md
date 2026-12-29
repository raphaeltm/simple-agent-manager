# Other workspace callbacks can still be refused while the node becomes ready

## Problem

A workspace callback reads who is calling, does its work, then checks again that the caller is still the
same runtime (`sameWorkspaceCallbackIdentity`). The check includes the node's status. When a starting
node reports ready between the two reads (`creating` to `running`), the check fails and the callback is
answered 410, although it is still the same runtime.

This was fixed for Git credentials only
(`tasks/archive/2026-12-27-instant-git-token-node-status-race.md`), because that is the only callback
seen to fail this way. The comparison guards about 18 callers and most of them hand out or store a
credential, so each one needs its own proof before it may accept the change.

## Context

Found by reading the code on 2026-12-29. A trial that relaxed the comparison for every caller showed:

- Reproduced with real routes on SQLite, the ready call landing just before the write: the ready and
  provisioning-failed reports (`transitionWorkspaceFromCallback`) and a task's step report
  (`setTaskStatus` and the step update in `routes/tasks/callback.ts`) are lost.
- The final writes repeat the node status in SQL, so they need the same change: those two, plus
  `routes/workspaces/agent-credential-sync.ts` and `scopedPinPredicate` in
  `services/provider-limit-credential-pin.ts`.
- Two callers rely on the exact comparison to notice a node that has **ended**, and would hand out a
  credential if it were only relaxed: `assertProviderLimitCredentialPin` and
  `mintWorkspaceCallbackTokenForNodeDelivery`.
- The final write in `agent-credential-sync.ts` does not compare `callback_generation`. A runtime
  replaced between the last check and that write, with every status reading the same again, is not
  noticed there. This is separate from the race and worth closing first.

## Acceptance Criteria

- [ ] `agent-credential-sync.ts` refuses the write when `callback_generation` changed after its last
      check. The test uses a real SQL engine and has a control for the current runtime.
- [ ] For each caller that is changed, on a real SQL engine and through its route: `creating` to
      `running` is accepted, and another node, another generation and an ended node are refused.
      Removing the check for that caller makes its refusal test fail.
- [ ] Callers that cannot overlap a starting node are left exact, with the reason written down.
