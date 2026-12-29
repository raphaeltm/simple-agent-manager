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

Found by reading the code on 2026-12-29, not seen in a running chat:

- A ready call that lands just before the write makes these reports fail: a workspace's ready and
  provisioning-failed reports (`transitionWorkspaceFromCallback`) and a task's status and step reports
  (`setTaskStatus` and the step update in `routes/tasks/callback.ts`).
- The final writes repeat the node status in SQL, so they need the same change: those two, plus
  `routes/workspaces/agent-credential-sync.ts` and `scopedPinPredicate` in
  `services/provider-limit-credential-pin.ts`.
- Two callers compare without a check of their own that the node has not **ended**, so a comparison that
  ignored the node's status would let them hand out a credential: `assertProviderLimitCredentialPin` and
  `mintWorkspaceCallbackTokenForNodeDelivery`.
- Separate from the race, and worth closing first: `agent-credential-sync.ts` can store a credential
  for a runtime that was replaced. It checks the token, reads the body, and only then reads the
  workspace's identity, so a body that arrives slowly can be matched to the new generation. The final
  write does not compare `callback_generation` either. It can only reach the credential that the
  workspace's own run was started with. Found by reading the code, not reproduced.

## Acceptance Criteria

- [ ] `agent-credential-sync.ts` refuses the write unless the workspace's `callback_generation` is still
      the one in the request's own token. The test replaces the runtime while the body is read, uses a
      real SQL engine and has a control for the current runtime.
- [ ] For each caller that is changed, on a real SQL engine and through its route: `creating` to
      `running` is accepted, and another node, another generation and an ended node are refused.
      Removing the check for that caller makes its refusal test fail.
- [ ] Callers that cannot overlap a starting node are left exact, with the reason written down.
