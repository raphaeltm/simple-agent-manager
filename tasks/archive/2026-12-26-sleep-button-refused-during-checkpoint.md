# Sleep is refused while the save after a turn runs

## Problem

Pressing Sleep a few seconds after the agent answers can fail, on VMs and in Instant chats, with
409 "The workspace took too long to acknowledge sleep" or with a 500. Nothing is lost and trying
again works. On staging, sleep about 0.3 s after an answer failed 4 of 6 times.

## Cause

After a turn the VM agent saves the workspace. That save holds the workspace lifecycle lock.

1. **409.** `bindHibernateRequestRuntime` (`session_snapshot_identity.go`) waited for the same lock
   before `handleHibernateAgentSession` could answer. The control plane gives that request 5 s
   (`DEFAULT_NODE_AGENT_BACKGROUND_REQUEST_TIMEOUT_MS`), then refused the sleep. It already asks
   again when the agent answers `accepted: false`, but that answer never came.
2. **500.** `waitForFinalSessionSnapshot` reads the save's state, then asks for the final save. When
   the save after the turn finished in between, its generation was new, so SAM took it for the
   final one. The real final save was still running, `beginSessionSnapshotStopping` refused, and
   the route answered 500 "Workspace sleep claim was cancelled before teardown".
3. The same 500 was the answer when a new message really cancelled the sleep.

## Change

- For a sleep, the handler tries the chat's snapshot lock first and answers `accepted: false` at once
  when a capture holds it (`sessionSnapshotHandlerInput`, `session_snapshot.go`). An accepted request
  keeps that lock for its capture, and a refused one gives it back. A save asked for after a turn
  still waits as before, for as long as its caller does (5 s): nobody would ask for it again.
- The control plane remembers which save was running. Neither its end nor its failure counts as the
  end or failure of the final one.
- A cancelled sleep is a designed refusal: 409 with a message.

## Bounds

A save after a turn took about 20 s on the test VM. SAM asks once a second, for at most
`SESSION_SNAPSHOT_REQUEST_TIMEOUT_MS` (5 minutes), and the chat's sleep route then answers 409 as
before. It stops earlier,
after `SESSION_SNAPSHOT_PROGRESS_IDLE_TIMEOUT_MS` (2 minutes), when the running save does not move:
the automatic sleep takes chats one after another, so one stuck save would hold up the others. An
agent that never answers still ends after 5 s.

Two small windows remain. Both were there before and need no follow-up: nothing is lost, and the next
save or a second press covers them.

- A save that starts and ends completely between SAM reading its state and the final request being
  accepted is still taken for the final one. If the final save has registered by the time SAM stops
  the workspace, the sleep is refused with 409; if not, the chat sleeps on that save, which is
  moments old.
- A save asked for after a turn can still be turned away in the moment between a running save giving
  back the workspace lock and the chat's snapshot lock. This was so before.

An older VM agent keeps today's behavior until its node gets the new agent.

## Acceptance Criteria

- [x] A sleep requested during a save waits for it and then sleeps:
      `hibernate_during_capture_test.go`, `chat-sleep-designed-errors.test.ts`
- [x] An agent that never answers still ends in the existing bounded failure (existing cases)
- [x] A test holds a save open, requests sleep through the real handler, then releases it
- [x] The failure of an earlier save does not fail the sleep, and one that no longer moves ends the
      wait (`chat-sleep-designed-errors.test.ts`)
- [x] A save asked for after a turn is not turned away at once by a running one, and a sleep during an
      eviction is still refused with 409 (`hibernate_during_capture_test.go`)
- [x] A sleep cancelled by newer use answers 409 and is not recorded as an error
- [ ] Verified on staging, on a VM and in an Instant chat, by sleeping right after an answer

## Post-mortem

**Class of bug.** A handler that has a "busy, ask again" answer, but takes the busy lock before it
can give it. **Why it was not caught.** Tests sent the sleep request to an idle agent, or called the
capture function below the handler, so nothing asked during a save. **Prevention.** The new tests
hold a save open and go through the real handler and the real route.

## Deferred

`POST /api/workspaces/:id/sleep` answers 500 when a save is still running (`SessionSleepError`), as it did
before. A cancelled sleep answers 409 there too:
`tasks/backlog/2026-12-29-workspace-sleep-route-answers-500-for-designed-refusals.md`.
