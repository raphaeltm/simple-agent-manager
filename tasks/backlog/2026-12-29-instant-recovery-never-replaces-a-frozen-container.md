# A recovery never replaces an Instant container that is there but frozen

## Problem

When the agent in an Instant container stops answering, SAM goes to recovery and calls
`startAndWaitForPorts` of the container library. The library does not start a container again that is
still there. It only asks its port, and it counts tries, not time: the limit of 30 s
(`portReadyTimeoutMs`) becomes about 530 s for a process that accepts connections and never answers. The
next attempt does the same. Between attempts, SAM ends the container with SIGTERM, which a frozen
process does not act on.

Measured on a test installation on 2026-12-29 with a frozen agent: the first attempt ended after 530 s,
and the same container was still there after 22 minutes. The chat did not come back until the test let
the agent run again. Whether SAM would have given up later by itself was not seen.

## Acceptance Criteria

- [ ] A recovery whose container is there and does not answer within its limit ends that container for
      certain (SIGKILL, `destroy()`) and starts a new one
- [ ] The limit is a time, not a number of tries
- [ ] A container that is only slow is not replaced
      (`tasks/archive/2026-07-21-instant-container-request-timeout-cancellation.md`)
