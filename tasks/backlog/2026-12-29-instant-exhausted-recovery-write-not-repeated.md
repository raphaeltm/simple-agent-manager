# Repeat the write that records an exhausted Instant recovery

## Problem

When an Instant chat has used up its recovery attempts, `exhaustRecovery()`
(`apps/api/src/durable-objects/vm-agent-container.ts`) calls `persistRuntimeRecoveryFailed` once to
write `error` to the node, the workspace and the agent session. If that database write itself fails,
nothing repeats it: the container object remembers `exhausted` and later requests return early. The rows
keep `recovery` or `running`, the chat is not shown as failed, and a message sent to it waits until it
expires (1 hour by default).

Found by review of PR #3362, by reading the code. Not observed on an installation.

## Acceptance criteria

- [ ] A failed exhaustion write is repeated by the next request or alarm until the rows show the failure
- [ ] A repeat after a stop, deletion or a newer incarnation changes nothing
- [ ] A test fails the write once at the database and then sees the chat fail visibly
