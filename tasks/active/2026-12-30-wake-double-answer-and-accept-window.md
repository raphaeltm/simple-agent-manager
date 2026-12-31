# Wake double answer and the prompt accept window

Owner: SAM task 01MAYWK1EYQJP8WCD5FYT4TP5R. Coordinator: task 01MAT689Y04HJPDHQ1PPS3RB9H. Idea 01MB1T41694KACJRHEJ6ZA4E5B.
Follow-up to #3391 (merged as 0a52527e8), which keeps chats on rented VMs going when the VM agent restarts.

## Problem

1. **Double answer on a wake that starts a fresh agent.** When a sleeping chat wakes with a queued human
   message and the agent cannot be restored (VM degraded restore, transcript-only fallback, Instant fresh
   start), the start prompt tells the agent to "answer the latest queued follow-up" while the queued message
   itself stays in the inbox and is delivered right after. The agent answers the same message twice.
2. **Accept window.** After #3391 the VM agent remembers that a turn was running so a restart can resume it,
   but it answered SAM (202 accepted, 200 duplicate, start accepted) before that marker was on disk. A VM
   agent crash in that window lost the turn: SAM believed it was delivered, the restarted agent did not know
   a turn had started.

## Research findings

- Fresh start: `agent-session-bootstrap.ts` (restore outcome not `restored`) and the Instant path
  (`instant-transcript-fallback.ts` via `vm-agent-container.ts`) send `initialPrompt` = the recovery prompt.
  The VM agent requires a non-empty `initialPrompt` (`agent_session_start_helpers.go`).
- ProjectData's submit sends `content`, `messageId = promptMessageId`, `deliveryId = inbox row id`
  (`vm-prompt-delivery-adapter.ts`). A VM receipt with the same fingerprint answers a later submit with
  `200 duplicate`, which the DO maps to accepted.
- `handleVersionedPromptDelivery` answers `200 duplicate` for any stored receipt state other than Accepted;
  `CompletePromptDelivery` updates only in-flight receipts.
- `Abort()` publishes an `error` completion that reaches the task error callback, so an admission that is
  refused before it starts needs a quiet release.
- A plain 409 `not_ready` means "busy" to the adapter: for an urgent message it calls `onBusyTurn`, which
  cancels the running turn, and the runner then re-nudges the delivery due at once
  (`prompt-delivery-runner.ts`). A refusal because the turn could not be saved must not look like that, or a
  VM that keeps failing to save is retried with no backoff. Reconcile mode applies only to a row still
  `delivering` when claimed, so a `retry_wait` row is always sent again, never reconciled.

## Design

- Part 1: the fresh start carries the head queued human message (read only, ProjectData
  `getFreshStartQueuedPrompt`) as `initialPrompt` with its `deliveryId` and `messageId` and the flag
  `queuedPrompt`. The VM start receipt then uses `promptDeliveryFingerprint`, so the DO's later submit of the
  same row gets `200 duplicate`. The recovery text moves to `injectedInstructions`. Gated on the VM capability
  `queuedPromptStart`; older agents keep today's behaviour.
- Part 2: `acp.AcceptPromptRecorded` writes and reads back the turn marker after the host is reserved and
  before any side effect of admission and before the receipt is claimed, so a claimed receipt (and so any
  `200 duplicate`) implies the marker is saved. A failed write releases the host quietly, leaves the receipt
  unclaimed, and answers `409 not_ready` (versioned start: `409 not_ready`; legacy start: `503`), so SAM's
  retry is taken later. Housekeeping prompts, own machines and Instant skip the marker; a chat with no record
  is not kept and skips it.

## Implementation checklist

- [x] VM: `QueuedPrompt` start field, `agentStartReceiptFingerprint`, capability `queuedPromptStart`
- [x] ProjectData: read-only queue-lane head (`fresh-start-queued-prompt.ts`), DO method, client
- [x] API: VM fresh start and Instant fresh start carry the queued message; recovery text to injected instructions
- [x] VM: `AcceptPromptRecorded`, `admitOnRecord` (replaced `releaseUnadmitted`, which could close `done` twice),
      `recordAcceptedTurn`; prompt delivery, the unversioned prompt path, and both start paths
- [x] Refusal carries `reason: "turn_not_saved"`; the adapter maps it to a `not_ready` retry with ordinary
      backoff and no `onBusyTurn` (`vm-prompt-delivery-submit-conflict.ts`)
- [x] Shared protocol fixture: `notSavedPrompt` and the `queuedPromptStart` capability
- [x] Docs: `session-troubleshooting.md`, `reference/vm-agent.md`
- [x] Tests (below), discrimination checked against pre-fix code
- [x] Verify #3378's v3 handoff assertions (review input only): its failed-save case is green here and red
      on the #3391 tree; completed and housekeeping pass; its after-marker case waits for a probe that exists
      only on #3378's branch and fails the same way on both trees
- [x] Specialist review, round 1 (go, security, cloudflare, task-completion): findings fixed; see PR body
- [x] Review fixes: queued start claimed at admission; untaken (`accepted`) receipt read as not taken and
      resent; fresh-start guards (unissued head, no attachments, sender still has access); lookup failure
      falls back to the wake's own prompt; failed chat save kept in memory (`unsavedSessions`); start
      refusal and failed starts leave no marker; old-agent gate tested
- [x] Flaky `TestARetryLeavesAnAgentThatCameUpAlone` (from #3391): test-only, see Notes
- [x] Specialist review, round 2 of the fix commits (go, security, cloudflare, task-completion): no
      CRITICAL; HIGH and MEDIUM fixed, see below and PR body
- [x] Round 2 fixes: one admission per queued start (`beginQueuedStart`; a repeat sent while the agent
      starts gets `202` and no second agent); a failed start clears the turn marker only while no prompt
      holds the host (`SessionHost.UnlessPromptHeld`); `takeDelivery` never reports an unclaimed receipt as
      taken; an unsaved chat record follows its status; the runner does not mark a chat working for a
      duplicate whose turn already completed; an attention answer refused by the agent (`409`) is released
      for the person to send again; error detail on the capability lookup; stale comments and docs
- [x] Remaining design windows filed: `tasks/backlog/2026-12-30-start-admission-windows.md`
- [x] Fresh review of the round 2 fix commit 93795b15a (go, cloudflare, task-completion): no CRITICAL or
      HIGH; validator PASS
- [x] Round 3 fixes: a start in another shape that arrives while the agent is still being selected leaves
      the outcome to that selection (`SelectAgent` reports whether it ran); an attention answer that finds
      no agent yet (`404`) is released; tests for the taken-elsewhere claim clear, a padded queued message,
      and a non-409 failure keeping its claim; docs on subtask messages corrected
- [x] Fresh review of the round 3 fix commit fcec64fd9: cloudflare no CRITICAL/HIGH/MEDIUM; go one HIGH (the
      quiet exit lost the start's prompt when the selection in progress was the browser's, a restart
      resume or a restore)
- [x] Round 4 fix: a start whose selection was skipped waits for the selection in progress
      (`SessionHost.WaitForAgentSelection`) and goes on from its result, sending its prompt or reporting the
      failure; tests drive a direct `SelectAgent` owner that succeeds and one that fails
- [x] Fresh review of the round 4 fix commit 1bb982142 (go): no CRITICAL or HIGH; three MEDIUM
- [x] Round 5 fixes: overlapping selections of two agent types are counted, so a waiter waits for all of them
      (M1); a plain start leaves the chat to a queued start of it that is under way, so the message is not
      answered twice (M2); the test log capture restores the log package; docs. M3 (a borrowed selection's
      failure reported as the start's) and the crash-restart case behave as on main: backlog cases 4 and 5
- [x] Fresh review of the round 5 fix commit 014864490 (go): no CRITICAL or HIGH. M1 (a plain start
      arriving first drops the queued start's recovery note; the message is still answered once) is backlog
      case 6 by the coordinator's decision. M2 (the queued-first subtest was not deterministic) fixed in
      93a9f39db, test only: the plain start is versioned, the test waits for its receipt to end (both of its
      exit paths end it) and the model holds its answer until then. The plain-first order fails without the
      bow-out (10 of 10); the queued-first order passes with and without it, because telling its two paths
      apart needs a pause point inside the queued start (a production change, not taken). L1 (retry of
      another agent type skipped; the validator showed this PR's overlap count introduced it) fixed in this
      PR: selections are counted per agent type
      (`TestARetryOfAFailedSelectionRunsWhileAnotherAgentTypeIsStillSelecting`, red with the old guard).
      L2 (two pre-existing double-answer orderings): backlog case 8.
      L3 (no test of the bow-out's marker clear): tested after all, by registering the queued start directly
      (`TestAPlainStartThatLeavesTheChatToAQueuedStartEndsItsTurnOnRecord`, red with the clear removed)
- [x] First staging run at 20f3c0ede (04:35 to 05:07Z on `staging`): all cases passed (Claude restart,
      fresh-start wake answered once, Codex answered across a restart). That Codex chat ran on the user's
      Codex OAuth credential, not in SAM mode, so it did not exercise the #3340 local route (see run 2). The recordings were lost
      when the workspace was replaced at a wake (they did not fit in the save), so the run is repeated
- [x] Merged main 5eae5fdb5 into the branch (eb24381ba)
- [x] Second staging run at 5a7f0be78 (07:42 to 08:30Z on `staging`), recordings in the Library under
      /pr-evidence/3405/ (caseA, caseB, caseC raw MP4s). A: Claude chat resumed after the VM agent was
      killed (load_session_ok, resumed_after_restart attempt 1, marker kept). B: session files deleted,
      sleep, message while asleep: "starting fresh" notice and one answer. C: Codex chat resumed after a
      systemctl restart (attempt 1, marker kept). Both test VMs deleted, slot released 08:30:02Z.
      Findings: (1) case B shows a raw "Agent startup failed: ACP LoadSession failed" line before the
      recovery notice, also in run 1; on main from code (restore path, unchanged here):
      `tasks/backlog/2026-12-30-failed-resume-shows-startup-error.md`. (2) Both runs' case C ran on the
      user's Codex OAuth credential, so neither exercised the #3340 local route (no SAM provider section in
      the agent's config.toml, OPENAI_BASE_URL unset, key not the stand-in). (3) After the restart, every
      Codex turn ends with the UI on "working" for about 30 s and then "Agent went quiet — no confirmed
      activity"; the server is idle on time. Worker logs: only those turns end with a message batch arriving
      after the last activity callback
- [x] Main-build control on `staging`, 2026-12-30 10:03 to 10:18Z, `main` a98bcb872: one Codex chat, a first
      turn, four turns, a turn that queued a `systemctl restart` of the VM agent, four turns after. The resume
      worked (marker kept, turns 5 to 8 answered). The "Agent went quiet" warning showed in 3 of 4 turns before
      the restart and 3 of 4 after, so finding (3) is on `main` and not from this PR. Every warning turn had a
      message batch reach the Worker after the idle report; a trailing activity report did not reliably clear
      it. Table and recording: `tasks/backlog/2026-12-30-late-message-batch-after-idle.md`.
- [x] Merge of `main` a98bcb872 (#3392): `SelectAgent` returns `(ran, err)`; the snapshot restore reads `err`
      as on `main`, the start helper reads `ran` (on `main` the start path never read the error). go-specialist:
      no CRITICAL or HIGH; its MEDIUM test gap fixed (`TestFreshHarnessRestoreCredentialOutageAnswersTemporaryFailure`,
      red with the error ignored), its MEDIUM on `main` filed
      (`tasks/backlog/2026-12-30-superseded-selection-still-launches.md`), LOW 3 and 5 fixed, LOW 4 left.
- [x] Merge of `main` a31755cfc (writable Claude state and bounded failures) and 519b36c61: the text merge
      was clean but did not compile. `main`'s readiness re-check in `AcceptPrompt` now returns the third value of
      `AcceptPromptRecorded`, with no record error (the record step never ran). Meaning checked: the re-check runs
      before the reservation and the record step; `main`'s new exits from `Run` (retired runtime as `not_sent`,
      filesystem refusal, cancel before invocation) each complete the attempt, so a turn put on record is ended;
      lock order has no cycle; `stateFailure` is cleared only after both duplicate-selection skips. vet clean on
      linux and darwin, with and without `integration`. Guard deletion repeated for the record step, a completion
      before the record, `UnlessPromptHeld`, the per-type selection guard and the restore outage: each red.
      go-specialist: no CRITICAL, HIGH or MEDIUM. Its LOWs on `main` filed
      (`tasks/backlog/2026-12-30-prompt-receipt-claimed-after-completion.md`,
      `tasks/backlog/2026-12-30-prompt-not-sent-has-no-chat-surface.md`); the slow-disk status stall left.
      Idle report and message batches: `messagereport/` and `session_host_reporting.go` are unchanged; a Claude
      turn now runs a filesystem probe after the `prompting` report, and after a non-crash `Prompt` error before
      `idle`. Codex has no probe, so its turn-end order is as in the a98bcb872 control.
- [ ] CodeRabbit request

## Acceptance criteria and tests

- [x] A wake with a queued message that starts a fresh agent answers it once: worker test
      `eviction-restored-session-prompt.test.ts` (degraded restore, transcript-only), red on main (2 turns).
- [x] Instant fresh start carries the queued message: container recovery test and unit tests.
- [x] A later submit of the same row gets `200 duplicate`, no second model turn: `queued_prompt_start_test.go`.
- [x] SAM never hears "accepted" before the turn is on disk (disk copied at the positive reply, then a restart
      from that copy resumes the turn): `accepted_turn_on_record_test.go` for follow-up prompts and starts.
- [x] A failed save refuses the prompt, leaves the receipt Accepted and the host ready; the retry is taken.
- [x] A repeated delivery is not answered positively before its turn is saved.
- [x] Housekeeping prompts and own machines accept without a marker.
- [x] A repeat of a queued start while its agent starts is one start (`TestAQueuedStartSentAgainWhileItsAgentStartsIsOneStart`).
- [x] A start that loses its agent keeps the turn of a prompt already admitted
      (`TestAStartThatLosesTheAgentLeavesAnAdmittedPromptsTurn`); a queued start puts no turn on record while
      its agent starts; a queued start whose save fails leaves the message open.
- [x] The runner marks the chat working for a duplicate only while its turn runs (unit and worker tests).
- [x] A refused attention answer is released, one that may have run is kept (`chat-prompt-cancel.test.ts`).
- [x] A plain start and a queued start of one chat answer the message once when they overlap, in either
      order of arrival (the queued-first order does not discriminate; see the round 5 review note). A plain
      start that arrives, or comes back from waiting, after the queued turn has ended can still answer
      again: backlog case 8
      (`TestAPlainStartLeavesAQueuedStartsMessageToIt`); overlapping selections are all waited for
      (`TestWaitForAgentSelectionCoversOverlappingSelections`).
- [x] A start that finds another selection under way waits for it: its prompt runs when the agent comes up, the
      failure is reported when it does not (`TestAStartWaitsForAnAgentSelectionItDidNotMake`).
- [x] The refusal reaches SAM's real adapter and delivery runner in a fixed order (refused, then retried and
      accepted): no turn is stopped, the retry is a fresh submit, one accepted delivery
      (`durable-prompt-delivery.test.ts`; body checked against the shared fixture on both sides).

## Notes

- Merged main (with #3391) into the branch with a merge commit; the merged tree differs from main only by this
  branch's two commits.
- `TestARetryLeavesAnAgentThatCameUpAlone` failed once under load on main. Cause: the test counted
  "recovering" in the fake control plane's shared list. The earlier agent's chat had already put one there
  (every agent start reports it), so the restart announcement alone met the count while host setup was still
  running. Reproduced every time by holding host setup 300 ms (message "the first attempt left no agent host",
  attempts = 0). Product order is sound: attempt 1 registers the host before starting the agent and reports
  its failure after. Fix: the fake records the attempt each restart-path "recovering" names; the test holds
  attempt 1 inside the agent start, checks the host is the registered one, releases, and waits for SAM to hear
  attempt 1 failed. The sibling `TestAChatThatCameBackInAnotherCheckoutDoesNotContinueItsTurn` had the same
  count and now waits the same way (it did not fail under the 300 ms hold).
- A provider-limit integration fake answered with a receipt in state `accepted` after the agent took it; the
  real VM says `in_flight` then. Fixed the fake.
