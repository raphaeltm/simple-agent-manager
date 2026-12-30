# A message batch that arrives after the idle report leaves the chat showing "working"

## Problem

At the end of a turn the chat can stay on "working" (Stop button, Steer box) for about 30 seconds after
the answer is complete, and then show the warning "Agent went quiet — no confirmed activity", although
the server recorded the chat as idle on time.

By code, on `main`, and seen on a `main` build (a98bcb872, see below):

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
4. A later activity callback does not reliably repair the browser. The debounced harness report
   (`nudgeHarnessActivityReport` → `flushHarnessActivityReport` → `reportCoalescedHarnessActivity`,
   `session_host_harness_work.go`) can land after the batch, but on the `main` build three turns showed
   the warning although an activity callback reached the Worker after the turn's last batch. Why a
   trailing callback sometimes clears "working" and sometimes not is not established; the reliable
   signal is a batch arriving after the idle report.

Nothing here depends on the agent type or on a restart of the VM agent, and the `main` build shows it
before a restart as often as after one, so it can hit any chat on a rented VM.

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

In that run only the turns that ended with a batch after the last activity callback showed the warning;
the `main` build below shows that rule is too simple. The recordings are in the project library under `/pr-evidence/3405/` (`caseC-3405b-raw.mp4`). #3405 changes none of
the functions named above.

Seen on a `main` build: yes. Main-build control on `staging`, 2026-12-30, `main` a98bcb872 (#3392,
whose changes do not touch the functions above), the same test account and prompts: one Codex chat,
a first turn, four turns, a turn that queued a `systemctl restart` of the VM agent (about 10:13:58),
and four turns after it. Browser outcome from the recorder's state log; Worker arrival times as above:

| Turn | Idle report | Last batch | Last activity | Warning |
| --- | --- | --- | --- | --- |
| First | 10:08:54.141 | 10:08:54.906 | 10:08:55.579 | no |
| 1 | 10:09:47.724 | 10:09:48.929 | 10:09:48.873 | yes |
| 2 | 10:10:42.558 | 10:10:43.631 | 10:10:44.203 | yes |
| 3 | 10:11:42.002 | 10:11:43.103 | 10:11:43.666 | no |
| 4 | 10:12:38.855 | 10:12:39.632 | 10:12:39.981 | yes |
| Restart turn | 10:13:37.534 | 10:13:38.927 | 10:13:38.844 | no (cleared by the resume's own reports, 10:13:55 to 10:14:35) |
| 5 | 10:14:55.133 | 10:14:55.555 | 10:14:55.496 | yes |
| 6 | 10:15:53.770 | 10:15:51.591 (before idle) | 10:15:53.770 | no |
| 7 | 10:16:47.539 | 10:16:48.980 | 10:16:49.165 | yes |
| 8 | 10:17:45.313 | 10:17:47.538 | 10:17:47.315 | yes |

The idle report is the activity callback matching SAM's recorded idle time. The warning showed in three
of the four turns before the restart and three of the four after it. Every turn with the warning had a
batch arrive after the idle report; turn 6, the only turn whose batches all came first, had none. Two
turns (the first, and 3) also had a batch after idle but no warning, so a late batch is necessary for
the warning and not sufficient; what else decides it is not established. The recording is
`/pr-evidence/3405/ctl-main-a98bcb872-raw.mp4` (Library file 01MB37V7Q2Z0BMX2X40HFCBYW4) in the project library.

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
