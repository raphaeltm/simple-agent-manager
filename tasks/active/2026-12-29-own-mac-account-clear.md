# Own Mac: clear scheduled jobs and leftover processes when a chat account is released

## Problem

On an own Mac each chat runs as a numbered macOS user (`_samwsN`). When a chat ends, the
number goes back to the pool and a later chat can get it. Releasing a number has to leave
nothing of the earlier chat behind that runs or is readable under the same user: scheduled
jobs (cron, at), per-user launchd records, System V IPC objects, processes and files in the
folders every user can write to.

Before this change a release removed processes, containers, builds and the account's own
folders, but did not clear scheduled jobs or launchd records and did not check the result.
A release that failed part-way still handed the number to the next chat.

Details of the gap are kept in a private idea until the fix ships.

## Research findings

- `accountLauncher.Remove` (`packages/vm-agent/internal/machine/accounts.go`) ran kill,
  `endContainers`, `leaveBuilds`, `clearAccount`, chflags and `access().dismiss`, with no
  final check of the Mac.
- `Prepare` runs both for a fresh number and when a sleeping chat wakes; a clear before a
  new chat must run only on a fresh claim.
- `freeNumber` already skips numbers that may still hold containers (`mayHold`).
- macOS 27.3.1: `/usr/lib/cron` links to `/private/var/at`; `cron.deny` and `at.deny`
  exist, no allow files; at jobs live in `jobs/` and `spool/` owned by the user's uid;
  launchd keeps `disabled.<uid>.plist` (and `loginitems.<uid>.plist`) in
  `/private/var/db/com.apple.xpc.launchd`; `ipcs -a` prints `T ID KEY MODE OWNER GROUP
CREATOR ...` with names or uids. Checked on the test Mac on 2026-12-29.
- The shared-folder check walks `sharedFolders` with `find -x ... -print -quit`: about
  4,400 entries, 0.04-0.15 s on the test Mac without SAM installed.
- The control plane retries a failed workspace deletion from 60 s, doubling to 1 h, and
  dead-letters after 24 h.

## Design (decision B, with the security review's changes)

1. The final check of the Mac's actual state is the authority. A number goes to a new chat
   only after every clearing step worked and the check finds nothing. The check before a
   new chat runs the same check.
2. While a release is incomplete, the number stays taken by its chat's link and a note
   (`state/clearing/<n>`, with since-when and reason) records it. A retried release that
   ends clear frees the number. Only something the check finds (`leftover`) can retire it:
   if still found after `SAM_ACCOUNT_CLEAR_RETIRE_AFTER` (default 1 h, 1 s to 24 h) the
   number is retired (`state/retired/<n>`). A check that could not look keeps it waiting.
3. Before a new chat: something found retires the number at once and the chat gets
   another (up to 3 tries). A check that could not look fails the start and gives the
   number back. A `state/checking/<n>` note, written before the link, makes a service
   that stopped mid-check check again before the chat starts.
4. System V objects count against a number only when its user made them (creator); objects
   others gave it are deleted with it. Mounts by the user and its mailbox are cleared and
   checked too.
5. A retired number goes to no chat and gets no folder entries when the service starts,
   unless a sleeping chat holds it. Only an uninstall brings it back.
   `sudo /opt/sam/bin/vm-agent machine accounts` lists waiting and retired numbers.
6. New users are added to `cron.deny` and `at.deny`; uninstall removes SAM's names.

Bound: with the control plane's retry schedule a release where the check keeps finding something is retired
on the first retry after the 1 h bound (about 63-65 min after the first try). Until then
the number is taken, which costs one of the Mac's chat numbers, not a chat.

## Checklist

- [x] Deny lists at account creation, removed at uninstall
- [x] Clear cron tabs, at jobs, launchd records and System V IPC objects at release
- [x] Final leftovers check (processes, schedules, launchd records, IPC, folder entries,
      shared folders) after release and before a fresh claim
- [x] Clearing and retired notes, time bound, `machine accounts` command
- [x] Retired numbers excluded from the claim and from entries at service start
- [x] Tests through `Prepare` and `Remove`, and of the real check with fake tool output;
      each guard deleted once and its test went red (31 mutations)
- [x] Security-auditor and go-specialist findings fixed (HIGH: creator-only attribution,
      only found leftovers retire; MEDIUM: depth-1 files, every step runs, find errors,
      sleeping chat keeps entries, mounts, interrupted check; LOW: note atomicity,
      fail-closed reads, reason text, deny lists read by line)
- [x] Docs: security architecture, VM agent reference (new env var)
- [x] Mac format checks (paths, deny files, ipcs columns, launchd records)
- [ ] Live proof on the test Mac: plant cron, at, a launchd job and a background process
      in one chat; end it; next chat on the same number finds none
- [ ] Live proof: a planted leftover that survives retires the number; the next chat gets
      a different number; `machine accounts` shows it
- [ ] Live: kept folders refuse a marker written by the chat user
- [ ] Remeasure the sweep with SAM and Docker installed
- [ ] Task-completion-validator review; re-review of the fixes

## Acceptance criteria

- A job left for a number is cleared before the next chat gets that number
  (`TestAJobLeftForANumberIsClearedBeforeTheNextChatGetsIt`).
- A number that cannot be cleared goes to no other chat
  (`TestANumberThatCannotBeClearedGoesToNoOtherChat`).
- A retried release that ends clear frees the number; one past the bound retires it
  (`TestARetriedReleaseThatEndsClearFreesTheNumber`,
  `TestAReleaseThatStaysUnclearPastTheBoundRetiresTheNumber`).
- A waking chat keeps its number without a clear (`TestAWakingChatKeepsItsNumberWithoutAClear`).
- A retired number gets no entries when the service starts
  (`TestARetiredNumberGetsNoEntriesWhenTheServiceStarts`).
- Live proof on the test Mac as listed above.

## What the check before a new chat does after a failed release

A failed release keeps the number taken, so no fresh claim reaches it until the release
succeeds or the number is retired. The check before a new chat is a second net for
something left after a release that passed (for example a file written between the check
and the next claim); it retires that number at once.
