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

## Intended fix

Move the per-request timeout INSIDE `VmAgentContainer.proxyHttp`, wrapping
`this.containerFetch(...)` (a real fetch that honors `AbortSignal`) with an
`AbortController`. This requires plumbing the caller's `requestTimeoutMs` budget
through `fetchVmAgentContainer` (`apps/api/src/services/vm-agent-container.ts`) and
`proxyHttp` — so the DO can distinguish the interactive budget (~30s) from the
create-workspace budget (~120s) and only abort/mark-interrupted when the request
is genuinely aborted, not merely slow.

## Acceptance criteria

- [ ] `proxyHttp` accepts a per-request timeout and aborts `containerFetch` via an
      `AbortController` when it elapses (real cancellation of the loser).
- [ ] `fetchNodeAgent` no longer marks the runtime interrupted for a request that
      the container fetch would have completed successfully.
- [ ] The create-workspace budget (`CF_CONTAINER_CREATE_WORKSPACE_TIMEOUT_MS`) is
      still honored — a long clone is not aborted by a shorter interactive timeout.
- [ ] Vertical-slice test: a slow-but-healthy container response past the
      interactive timeout is preserved (no `beginUnexpectedRecovery`, no D1 flip to
      `recovery`); a genuinely aborted/dead request still begins recovery.
- [ ] Remove the "Known limitation" comment in `node-agent.ts` referencing this task.

## Context

Discovered during code review of the Instant runtime recovery state machine
(finding CF4, branch `sam/diagnose-fix-remaining-production-0dvhf5`). Marked a
JUDGMENT / MEDIUM call; the reviewer accepted the bounded documented deferral
because the preferred signal-wiring is unsafe and the complete fix spans a
non-owned service file.

## Seen live: a requested sleep that had already saved answered 409

staging2, 2026-12-29, while testing PR #3348 (which does not change the sleep path). One attempt:

| Time (UTC)  | What happened                                                             |
| ----------- | ------------------------------------------------------------------------- |
| 03:06:37.7  | Sleep requested                                                           |
| 03:06:40.9  | Final save starts                                                         |
| 03:06:42.7  | Uploads start; they end at 03:06:43.7                                     |
| 03:06:46.44 | `session-snapshot/complete` answers 200 after 2.1 s                       |
| 03:06:46.49 | Recovery starts, cause `request_timeout`                                  |
| 03:06:46.70 | The sleep request answers 409 `hibernate_timeout`, 9.0 s after it started |

The sleep path asks the container with the background limit
(`session-sleep-snapshot-wait.ts`, `background: true`; default 5 s in `node-agent.ts`). The save took
slightly longer, so a container that had just finished saving was put into recovery, and its later
callbacks were refused. The chat then refused messages too
(`2026-12-29-instant-recovery-refuses-prompts-as-dead-target.md`).

It is not rare there: of seven recoveries logged between 22:00Z and 03:12Z, five had this cause and
two were ordinary idle sleeps. Other sleep requests in the same logs succeeded in 17 to 106 s.

- [ ] A sleep whose save completes is not answered 409 and starts no recovery, even when the save
      takes longer than the background limit.

### Cause of that timeout (found 2026-12-29)

The request that timed out was waiting for a lock, not for slow work:

1. When a turn ends, SAM starts an after-turn save (`apps/api/src/services/acp-activity-idle-snapshot.ts`). The VM agent holds the workspace lifecycle lock for the whole save (`startBackgroundSessionSnapshot` in `packages/vm-agent/internal/server/session_snapshot_coordinator.go`).
2. A sleep requested meanwhile sends its own save request. Before that request is answered, `bindHibernateRequestRuntime` (`packages/vm-agent/internal/server/session_snapshot_identity.go`) waits for the same lock. The "already saving" answer (`accepted: false`), which SAM would poll on, comes only after that wait.
3. If the running save needs more than 5 more seconds, SAM's request times out and `markVmAgentContainerRequestInterrupted` retires the container.

Reproduced on main at `32ac6138e` through the real handler: with a save that takes 6 s, a second save request is answered after 6.03 s. Any chat whose save takes longer than about 5 s can hit this when it is put to sleep right after a turn.

- [ ] A save request that arrives while a save is running is answered at once, with a handler test in which the running save outlasts SAM's 5 s limit.

### Same result on main and on PR #3348 (measured 2026-12-29)

The same rounds were run on staging2 on both builds: a sleep asked about 0.3 s after a turn ended, six
times, then one chat stopped in the middle of a turn.

| Build                              | Slept              | Failed                                                                 |
| ---------------------------------- | ------------------ | ---------------------------------------------------------------------- |
| main `32ac6138e`, 04:08-04:14Z     | 2 (9.9 s, 9.8 s)   | 4: 500 after 7.1 s and 6.9 s, 409 after 3.5 s and 9.9 s (one recovery) |
| PR #3348 `52f7be270`, 04:24-04:30Z | 2 (10.6 s, 10.0 s) | 4: 500 after 6.3 s and 6.4 s, 409 after 3.8 s and 8.9 s (one recovery) |

The stop in the middle of a turn started a recovery (`request_timeout`) on main. On PR #3348 it took
12.5 s and started none.
