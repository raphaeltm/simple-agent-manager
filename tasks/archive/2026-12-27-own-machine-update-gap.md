# A chat waits for a machine that updates itself, and a busy processor does not refuse it

Idea `01KY7M8N1RBC4ZV6ZKSNG878B3`. Follow-up of PR #3289 and PR #3290, found in the live test of PR #3293.

## Problem

In a pool that has only a person's own machines, a chat or a wake is refused at once when:

1. SAM was just updated. Each machine asks for its new agent about every two minutes
   (`packages/vm-agent/internal/machine/run.go`, `renewInterval`), so for some minutes it runs the old one and
   `reusableNodeExclusion` refuses it.
2. Another chat keeps the processor fully busy: `measuredAdmissionDiagnostic` refuses an occupied node from
   85% load, although the reservations leave room.

## Research findings

- `handleNodeSelection` (`task-runner/node-steps.ts`) already waits for a preferred node by staying in the step
  and setting an alarm. The same pattern fits here.
- A machine that is off keeps its old version. The version check comes first, so it hid that the machine is
  off, and the person read the wrong reason after every update of SAM.
- The final reservation repeats the processor check in SQL (`workspace-admission-sql.ts`), so both must agree.
- CPU is compressible (rule 74): the reservations stay the authority. Memory and disk keep their vetoes.

## Checklist

- [x] Wait for a machine that is on and has the old version, for `machines.updateWaitMinutes` (default 5)
- [x] No wait when the pool can rent a cloud VM, or when the machine is off; a machine that is off says so
- [x] After the wait, a sentence that names the update, with its own failure card
- [x] No CPU ceiling for a person's own machine, in the evaluator and in the reservation SQL
- [x] Docs: own machines, compute pools, admin settings, configuration, Durable Objects

## Found in review

- [x] A wake starts its own wait: `reactivate` clears the start of the last one
- [x] The new version can report before the tunnel is up: a run that waits keeps looking
- [x] A machine that serves another project neither starts a wait nor explains a failure
- [x] What an earlier look found does not explain a later one that finds no node

A run pinned to one machine through the API still fails at once on an old version (`api.md` says so). No
screen does that.

## Bounds

A machine asks every 2 minutes, downloads about 40 MB (half a minute at 10 Mbit/s) and restarts, so 5 minutes
covers the slow case. The run looks again every 5 seconds: at most 60 looks, once per run
or wake (`machineUpdateWaitStartedAt`, reset in `reactivate`). The setting stops at 15 minutes, because the
stuck-task sweep fails a queued run after 20.

## Acceptance criteria

- [x] A run started in the gap places on the machine once it reports the new version
- [x] It fails after 5 minutes with a sentence about the update
- [x] A machine with load far above its cores takes a second chat; a nearly full disk still refuses it

All in `apps/api/tests/unit/routes/machine-join-to-chat.test.ts`, through the real join, selection and
reservation. Each of the five guards was removed once and the intended test failed.
