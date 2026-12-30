# Own-machine chats stopped before Stop started sleeping them

## Problem

Before Stop on an own machine slept the chat (`services/own-machine-workspace-stop.ts`), Stop left a
chat `stopped` with its processes still running on the machine and its slot taken. Those chats can
neither sleep nor wake: Stop now refuses a `stopped` own-machine chat with a hint to delete it.

## Context

Deleting such a chat works and ends every process of its slot (seen live on the staging2 test Mac on
2026-12-30 at 03:21Z). Found while fixing Stop
(`tasks/active/2026-12-30-own-machine-stop-ends-chat-processes.md`).

## Acceptance Criteria

- [ ] Decide whether existing `stopped` own-machine workspaces get a one-off repair (explicit
      deletion, or a notice to their owners) or are left to their owners to delete
- [ ] If repaired: the repair ends their processes and frees their slots, with a real-SQL test that
      selects only `user-owned` nodes
