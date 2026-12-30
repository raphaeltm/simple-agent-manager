# Own Mac switched builds three times in 8 seconds during a staging deploy

## Problem

During one staging deploy an own Mac installed the new VM agent build, went back to the
previous build, then forward again, all within about 8 seconds. One update was intended.
The service restarted three times, and the middle step was a downgrade.

## Context (observed 2026-12-29 on staging2)

The own Mac was joined to staging2 and running release `24be068f`. The staging2 deploy of
branch `sam/own-mac-account-sweep` (head `5b90a02b4`, release `75589b6c`) ran from 14:36:58Z
to 14:45:45Z. The Mac's service log (`/opt/sam/state/machine.log`) shows:

| Time (UTC) | Log line |
| --- | --- |
| 14:43:01.70 | `machine: updated` from `24be068f` to `75589b6c` |
| 14:43:05.08 | `opening the SAM tools listeners of a running slot` (chat A's workspace) |
| 14:43:06.31 | `machine: updated` from `75589b6c` to `24be068f` |
| 14:43:06.42 | `24be068f` signs the program with the hardened runtime and declines to restart from it (`it did so lately`) |
| 14:43:08.95 | `machine: updated` from `24be068f` to `75589b6c` |
| 14:43:11.83 | `opening the SAM tools listeners of a running slot` (chat A's workspace) |
| 14:43:12.65 | `tools and shared agents ready` |

Each `machine: updated` line is written by a newly started service program, with the
previous release as `from`. So the service really swapped programs and restarted three
times; this is not just three reported targets.

A chat (uid 5200, workspace `01MB13FYVX4T51VF03SR7SBQZT`) was running at the time. Its agent
process (pid 96655) started before the flips and was still running at 14:50Z, so the
restarts did not end the chat. Its SAM tools listeners were closed and reopened at each
restart (14:43:05Z and 14:43:11Z).

### It happened again on the next deploy

The next staging2 deploy of the same branch (head `28177c3e7`, release `d3c92f7c`, deploy
completed 15:12:22Z) showed the same pattern. This time the old build ran for two minutes
between the flips:

| Time (UTC) | Log line |
| --- | --- |
| 15:09:39 | `machine: updated` from `75589b6c` to `d3c92f7c` |
| 15:09:41 | `machine: updated` from `d3c92f7c` to `75589b6c` |
| 15:11:49 | `machine: updated` from `75589b6c` to `d3c92f7c` |

So this is not a one-off, and it happens on every deploy observed so far.

## Suspected cause (guess, not verified)

- Two Worker versions answering during the deploy, each naming its own release as the one
  machines must run, so the Mac followed each answer in turn; or
- the updater's trial of the new program giving up within seconds and putting the previous
  program back.

Neither has been checked against the control plane's logs or the updater code.

## What decides how serious it is

- A chat survived this time. Would each flip restart a chat that is in the middle of a
  prompt (SAM tools listeners closed for a few seconds each time, requests in flight cut)?
- Could a downgrade to a build that the control plane no longer accepts refuse new chats
  for a while (as seen earlier today after an undone update: "build differs")?
- Does the same happen on every installation's deploy, production included, for every
  joined Mac and VM node?

## Acceptance Criteria

- [ ] Root cause established from the control plane's logs or code, with a citation
- [ ] A node never switches to an older release during a deploy unless the release it
      runs is refused (test with two release answers arriving out of order)
- [ ] At most one service restart per intended update, shown on a staging deploy with a
      joined own Mac and a running chat
