# Deliver a message sent while an Instant chat recovers

## Problem

When an Instant (cf-container) runtime ends unexpectedly, or a request to it is reported lost, the
chat goes to `recovery` and its next request restores it. A message sent then was refused for good
with `dead_target`: nothing restarted the container and the message got no answer. The full report is
`2026-12-29-instant-recovery-refuses-prompts-as-dead-target.md` in `tasks/backlog/`, added by PR #3348.
Its second half (a recovered chat keeps its container slot) is separate work.

## Cause

`persistRuntimeRecovering` (`apps/api/src/durable-objects/vm-agent-container-recovery.ts`) marks the
node `unhealthy` together with `recovery`. `resolveVmPromptDeliveryTarget`
(`apps/api/src/services/vm-prompt-delivery-target.ts`) read `unhealthy` as "gone" before it looked at
the statuses. Past that check, the agent session's own `recovery` status would have made it wait
without ever sending the request that starts the restore.

## Transitions

| Runtime state                                    | Delivery answers                               |
| ------------------------------------------------ | ---------------------------------------------- |
| Instant, node and workspace `recovery`           | ready: the capability probe starts the restore |
| the same, caller may not wake (steer, reconcile) | `session_not_awake`, nothing starts            |
| the same, a sleep owns the session               | wait                                           |
| recovery attempts exhausted (`error`)            | refused, chat shows as failed                  |
| stopped, deleted, deletion confirmed, agent over | refused at once                                |
| rented VM, `unhealthy`                           | refused at once, as before                     |

The wait is bounded twice: by the container's own recovery attempts
(`CF_CONTAINER_RECOVERY_MAX_ATTEMPTS`, default 2) and by the delivery's lifetime.

## Checklist

- [x] Reproduce through the real container object, recovery write and delivery alarm on SQLite
- [x] Treat a recovering Instant runtime as reachable; keep every other refusal
- [x] Tests for both causes of recovery, exhaustion, non-waking callers, a sleep claim, and controls
- [x] Delete each new condition once and confirm its test fails
- [x] Extend `.claude/rules/58`

## Acceptance criteria

- [x] A message to an Instant chat in `recovery` restores it and is answered once
- [x] The test fails on the previous code
- [x] A deleted, stopped or failed Instant runtime is still refused at once
- [x] An unhealthy rented VM is still refused
- [x] A recovery that never finishes ends in a visible error

Tests: `apps/api/tests/integration/instant-idle-sleep-wake.test.ts`, "a message sent while an awake
container recovers". Live proof is in the pull request.
