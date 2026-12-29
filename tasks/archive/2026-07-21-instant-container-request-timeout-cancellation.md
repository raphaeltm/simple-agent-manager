# Instant (cf-container) request-timeout race does not cancel the loser

## Problem

`fetchNodeAgent` (`apps/api/src/services/node-agent.ts`) races the cf-container
DO RPC (`fetchVmAgentContainer` → `VmAgentContainer.proxyHttp`) against a bare
`setTimeout`. On timeout it calls `markVmAgentContainerRequestInterrupted`, which
begins unexpected recovery (flipping the workspace/node/agent-session to
`recovery` in D1) — even though the DO RPC may still be in flight and succeed.

For a **slow-but-healthy** request that exceeds the interactive timeout, this is a
false recovery + a false "delivery interrupted" message to the user.

## Why the obvious fix does not work

Wiring an `AbortController`/signal to the container Request is a **proven
regression**: SPIKE PR #1544 ("avoid abort signal in container node fetch") is the
reason `requestInitWithoutSignal` strips the signal before the DO RPC. An
`AbortSignal` does not cross the JSRPC boundary cleanly, so it cannot cancel the
in-flight container fetch from the `fetchNodeAgent` layer.

## Outcome (2026-12-29)

Fixed differently from the first plan. That plan moved the limit into `proxyHttp` and aborted the
container request there. An aborted request is still a request that was only slow, so it says nothing
about whether the container is alive, and aborting could end work that was about to finish.

`VmAgentContainer.markRequestInterrupted` now asks the vm-agent first (`vmAgentAnswers`,
`apps/api/src/durable-objects/vm-agent-container-health.ts`): `GET /health` on the container's direct
port, which takes no lock in the agent and never starts a container. If it answers, nothing is retired.
If it does not, recovery starts as before.

| The container                             | What SAM does                                 | What the caller gets                       |
| ----------------------------------------- | --------------------------------------------- | ------------------------------------------ |
| is gone, or answers nothing               | recovery, as before                           | its error, at most 5 s later than before   |
| is alive but slow                         | nothing; the request goes on in the container | its own timeout error, after its own limit |
| is alive, but this one request never ends | nothing                                       | the same error at the same moment          |

The 5 s is the existing background request limit (`NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS`).

Changed on purpose: a vm-agent that still answers `/health` but is stuck on one request is no longer
restarted by that timeout. A rented machine has always behaved this way.

### Seen before the fix

- Stopping a chat in the middle of a turn started a recovery with the cause `request_timeout`.
- The regression test for a slow stop signal failed on the old code: node, workspace and agent session
  were all in `recovery` although the agent answered.

### Not part of this fix

- The Sleep button is still refused while the agent saves after a turn: the hibernate request waits for
  the agent's workspace lock (`tasks/backlog/2026-12-26-sleep-button-refused-during-checkpoint.md`).
  The refusal no longer costs the container.
- A container that is already recovering or waking: a call still waits for the Durable Object's
  lifecycle lock, as before. The health question is asked under that lock, after the check for a
  recovery in progress, so a call that waited out a recovery does not retire the container it restored.
  A stop or sleep can wait up to 5 s for it, only when the container answers nothing.

## Acceptance criteria

- [x] A slow request leaves node, workspace and agent session as they were: slow stop signal, slow sleep
      request, slow answer to a message, archiving during a turn.
- [x] The message whose answer was slow is delivered once.
- [x] A container that is gone, or that answers nothing, is still recovered, and the caller gets its
      error in bounded time.
- [x] The limit for creating a workspace is unchanged.
- [x] The "Known limitation" comment in `node-agent.ts` is gone.
- [x] Shown on staging with a real container (see the pull request).

Tests: "a request that takes longer than SAM waits" in
`apps/api/tests/integration/instant-idle-sleep-wake.test.ts`, and "a request whose caller stopped
waiting" in `apps/api/tests/unit/durable-objects/vm-agent-container-recovery.test.ts`.

## Context

Discovered during code review of the Instant runtime recovery state machine
(finding CF4, branch `sam/diagnose-fix-remaining-production-0dvhf5`). Marked a
JUDGMENT / MEDIUM call; the reviewer accepted the bounded documented deferral
because the preferred signal-wiring is unsafe and the complete fix spans a
non-owned service file.
