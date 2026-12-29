# Sleep on a chat whose agent hangs answers 500 after 33 s

## Problem

A person presses Sleep while the VM agent process hangs. After 33 s the chat's sleep route answers
500 "Internal server error" and names no reason. For a slow save it answers 409 with a sentence the
person can act on.

Before the final save, a required sleep asks the agent to end the running turn
(`endAgentTurnForRequiredSleep()`, `apps/api/src/services/session-sleep-required-turn-end.ts`). A person's Sleep
uses the interactive limit (30 s) there. When the agent does not answer, the function throws
`RequiredSleepTurnEndError`, and `isSafeSleepDeferral()` does not list it.

## Context

Found on staging2 on 2026-12-29, in the control run for the slow-request fix: an Instant chat's
agent process was stopped with SIGSTOP, then Sleep was pressed. The container was replaced and the
chat answered again, so only the answer to the person is wrong.

## Acceptance criteria

- [ ] Sleep on a hung agent answers 409 with a readable reason on the chat route.
- [ ] It is decided whether a person should wait 30 s for the turn end, and the limit follows that.
- [ ] A test goes through the real sleep route, for a VM and an Instant chat.
