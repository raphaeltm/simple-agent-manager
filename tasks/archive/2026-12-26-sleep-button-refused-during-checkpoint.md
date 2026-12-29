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

- The handler tries the chat's snapshot lock first and answers `accepted: false` at once when a
  capture holds it (`sessionSnapshotHandlerInput`, `session_snapshot.go`). An accepted request keeps
  that lock for its capture, and a refused one gives it back.
- The control plane remembers which save was running and does not accept it as the final one.
- A cancelled sleep is a designed refusal: 409 with a message.

## Bounds

A save after a turn took about 20 s on the test VM. SAM asks once a second, for at most
`SESSION_SNAPSHOT_REQUEST_TIMEOUT_MS` (5 minutes), and then answers 409 as before. An agent that
never answers still ends after 5 s.

An older VM agent keeps today's behavior until its node gets the new agent.

## Acceptance Criteria

- [x] A sleep requested during a save waits for it and then sleeps:
      `hibernate_during_capture_test.go`, `chat-sleep-designed-errors.test.ts`
- [x] An agent that never answers still ends in the existing bounded failure (existing cases)
- [x] A test holds a save open, requests sleep through the real handler, then releases it
- [x] A sleep cancelled by newer use answers 409 and is not recorded as an error
- [ ] Verified on staging, on a VM and in an Instant chat, by sleeping right after an answer

## Post-mortem

**Class of bug.** A handler that has a "busy, ask again" answer, but takes the busy lock before it
can give it. **Why it was not caught.** Tests sent the sleep request to an idle agent, or called the
capture function below the handler, so nothing asked during a save. **Prevention.** The new tests
hold a save open and go through the real handler and the real route.
