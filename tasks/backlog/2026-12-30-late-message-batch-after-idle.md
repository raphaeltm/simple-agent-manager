# A message batch that arrives after the idle report leaves the chat showing "working"

## Problem

At the end of a turn the chat can stay on "working" (Stop button, Steer box) for about 30 seconds after
the answer is complete, and then show the warning "Agent went quiet — no confirmed activity", although
the server recorded the chat as idle on time.

By code, on `main` (traced in the code; whether it is seen on a `main` build is pending, see below):

1. At the end of a turn `markPromptDone` (`packages/vm-agent/internal/acp/session_host_prompt.go`)
   reports `idle` through `reportActivity`, which posts it from its own goroutine
   (`sendActivityReport`, `session_host_reporting.go`).
2. Streamed message chunks are not sent at the end of a turn. `messagereport.Reporter.flushLoop`
   (`packages/vm-agent/internal/messagereport/reporter.go`) sends the outbox on a fixed ticker of
   `BatchMaxWait`, 2 s by default (`messagereport/config.go`, `MSG_BATCH_MAX_WAIT`). Nothing flushes it
   when a turn ends.
3. So the last up-to-two seconds of chunks can reach the ProjectData DO after the idle report. In the
   browser, `onMessage` in `apps/web/src/components/project-message-view/useSessionLifecycle.ts` sets
   the activity to `responding` and arms the verify timer for every non-user message. The idle
   broadcast has already been applied, so nothing clears it until `useActivityVerifyTimer` reads the
   server state, finds it idle, and calls `onVerifiedStale`, which shows the warning.
4. A later activity callback repairs the browser: the debounced harness report
   (`nudgeHarnessActivityReport` → `flushHarnessActivityReport` → `reportCoalescedHarnessActivity`,
   `session_host_harness_work.go`) lands after the idle report only when the turn's last tool-call edge
   falls within its 750 ms debounce of the turn end, and it is skipped when it would repeat the last
   successful report.

Nothing here depends on the agent type or on a restart of the VM agent, so if the order occurs on `main`
it can hit any chat on a rented VM.

## Context

Seen in PR #3405's second staging run (head 5a7f0be78, `staging`, 2026-12-30), in a Codex chat after a
`systemctl restart` of the VM agent: both turns after the restart ended with the warning. Worker request
log arrival times (Workers Observability; activity callback = `POST
/api/projects/:p/acp-sessions/:acp/activity`, batch = `POST /api/workspaces/:ws/messages`):

| Turn | Last arrivals | Warning |
| --- | --- | --- |
| Codex after restart, 1 | activity 08:21:43.652, batch 08:21:44.233 | yes |
| Codex after restart, 2 | activity 08:25:15.371, batch 08:25:15.444 | yes |
| Codex before restart | batch 08:20:14.167, activity 08:20:14.538 | no |
| Codex first turn | batch 08:08:34.221, activity 08:08:34.933 | no |
| Claude after restart | batch 08:06:38.902, activity 08:06:39.678 | no |
| Claude first turn | batch 08:05:37.019, activity 08:05:37.028 | no |
| Claude fresh wake | batch 08:15:03.226, activity 08:15:04.032 | no |
| Claude, other turn | batch 08:11:56.868, activity 08:11:57.541 | no |

Only the turns that end with a batch after the last activity callback show the warning. The recordings
are in the project library under `/pr-evidence/3405/` (`caseC-3405b-raw.mp4`). #3405 changes none of
the functions named above.

Seen on a `main` build: pending (a main-build control run on `staging`, four Codex turns before a
restart of the VM agent and four after, is queued). The Worker logs of the last deploy whose VM agent
and chat code equal `main` (ef4abc595, 06:39 to 07:47) hold a single chat turn, which ended with the
activity callback last (batch 06:44:35.898, activity 06:44:36.385); one turn says nothing about how
often the order occurs.

## Proposed fix

Make the idle report the last thing SAM hears about a turn:

- In the VM agent, flush the message outbox for the session before `markPromptDone` posts `idle`
  (a `FlushNow`-style call on the reporter, bounded by a short deadline so a slow control plane cannot
  delay the idle report indefinitely), or
- in the browser, do not let a late message of an already finished turn move an idle chat back to
  `responding`: only a working activity signal (or a message newer than the idle broadcast's turn)
  should do that.

The VM agent change fixes the order for every client; the browser change makes the UI robust to any
remaining reordering. Both are small; doing the browser change alone leaves the DO briefly holding
messages after idle, which other readers may also misinterpret.

## Acceptance Criteria

- [ ] A test drives a turn whose last chunk is enqueued just before the turn ends and asserts the
      control plane receives every message of the turn before the `idle` report.
- [ ] A browser test delivers the idle broadcast and then a late message of the same turn and asserts
      the chat stays idle with no "Agent went quiet" warning, with a positive-render assertion beside it.
- [ ] On staging, eight consecutive turns (with and without a VM agent restart) end without the warning.
