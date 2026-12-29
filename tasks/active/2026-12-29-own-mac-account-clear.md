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

## Design (decision B, with both security reviews' changes)

1. The final check of the Mac's actual state is the authority. A number goes to a new chat
   only after every clearing step worked and the check finds nothing. The check before a
   new chat runs the same check.
2. Three stored states. A number that is not clear waits (`state/clearing/<n>`: since,
   reason, `found` or `could not look`, attempts, last try). Only something the account itself
   must have made (`leftover`: a process, cron/at job, launchd record, System V object it
   created, mount, entry on SAM's folders) retires it (`state/retired/<n>`), after
   `SAM_ACCOUNT_CLEAR_RETIRE_AFTER` (default 1 h, 1 s to 24 h) on release, at once before a
   new chat. What another account could have put there (an object given to it, mail, a file
   in the shared folders: `planted`) is cleared but only holds the number. A check that could
   not look, or a failed step, keeps it waiting. `machine accounts` prints all three.
3. Spacing: SAM's slot loop calls Remove every 15 s for a deleting chat, and the control plane
   retries too. A waiting number is tried again only after `retryAfter(attempts)`: 1, 2, 4, 8,
   16 min, then every `SAM_ACCOUNT_CLEAR_RETRY_MAX` (default 30 min, 1 min to 24 h). Each try
   is bounded (`containerRemoveTimeout`, 2 min, for clear and check; `SAM_ACCOUNT_CHECK_TIMEOUT`,
   default 2 min, for the check alone).
4. Before a new chat: a number that is not clear is retired (leftover) or waits, and the chat
   tries the next free number, up to 3. A `state/checking/<n>` note, written before the link,
   makes a service that stopped mid-check check again before the chat starts.
5. Pool dry: claim refuses at once with the counts of numbers in use, waiting and retired
   (`noRoom`); running chats are untouched.
6. Mounts are listed from the kernel (getfsstat, by owner uid) and unmounted by device node
   (`diskutil unmount force /dev/diskN…`), never by the chat-chosen folder name. Non-disk
   mounts are left (and found).
7. Recovery: a waiting number returns at its first try that ends clear (SAM's retry or a new
   chat; the note survives a restart or reboot and keeps the spacing). The owner can force
   an immediate try by deleting `state/clearing/<n>`. A retired number returns only when its
   note goes: uninstall, or `sudo rm /opt/sam/state/retired/<n>`.
8. New users are added to `cron.deny` and `at.deny`; uninstall removes SAM's names.

## Arithmetic (rule 81)

- Numbers: `accountLimit` = 1000 (`_samws0` to `_samws999`), plus the installer's own.
- Tries of a waiting number: at 0, 1, 3, 7, 15, 31, 61 min after the first failure, then
  every 30 min; 6 tries in the first hour, 48 a day after that. Each try is bounded, so a
  number that cannot be looked at costs at most ~2 min of check time per try, never a loop.
- A release that keeps finding a leftover is retired at the first try at or past the 1 h
  bound: the try at 61 min (at most 15 s later, the slot loop's period).
- A number that cannot be looked at waits for as long as the cause lasts, never retired.
- Running the pool dry: only a leftover the account itself made retires a number, so one
  chat can retire only its own number, once. Retiring all 1000 needs 1000 chats that each
  leave one, about an hour of failed releases each; a new chat is then refused at once with
  the counts. A chat that makes every check time out (for example by flooding a shared
  folder with files) makes numbers wait, not retire; they come back once its own release
  deletes its files.

## Files of a released chat

The release walks every place a chat's user can write besides its own home, and removes what
that user left there, before the number goes to another chat.

- Where: the shared folders every Mac has, the chats folder, the `/private/var/folders` folders
  of SAM's users, and every folder open to everybody elsewhere on the data volume
  (`/System/Volumes/Data`). That last set comes from a list of the whole volume
  (`sweepInventory.list`, `accounts_sweep_inventory.go`), and a release waits for one that began
  after its chat started. One list serves every release waiting at the time. A list that fails
  clears nothing, and the next one may begin 10 min later.
- How: one walk for all waiting numbers (`fileSweeper.try`, `accounts_sweeper.go`), through
  open descriptors, never following a link (`sweepWalk`, `accounts_sweep.go`). Each removed
  file is first closed to all and emptied. Flags are cleared before delete. A walk is followed
  by check rounds over the folders that changed since it began, until a round finds none.
- Bounds: each try runs at most `sweepTryTimeout` (60 s) and goes on where the last one stopped.
  A try that got further is followed after 15 s and does not count as a failed try. The list
  and the walk run at background I/O priority, on the data volume only.
- Fail closed: a folder the walk cannot look into makes every number of that walk wait
  (`could not look`). The only exceptions are folders macOS keeps from root itself (the count
  is in `machine accounts` and `state/sweep.json`) and a short fixed list of places left out.
- The home is deleted by the account removal; flags are cleared there as well.

## Arithmetic for the walk (rule 81)

Measured on the test Mac (macOS 27.3, as root, background priority):

| What was walked | Entries | Walk | Check round |
| --- | --- | --- | --- |
| Shared places, chats, `/private/var/folders` | 9,425 | 0.59 s | 0.24 s |
| 200k-file test tree (warm) | 200,600 | ~1.4 s (~140k/s) | 0.25-0.39 s |
| Whole data volume (the list) | 873,161 | 28-34 s (~26k/s) | - |

- Outer limit: a Mac whose shared places hold 50M entries. Walk ~360 s warm, so about 6 tries of
  60 s, each followed 15 s later; the check rounds ~100 s, about 2 more tries. About 10 min
  from release to a free number, warm; perhaps 4x that cold. The number waits meanwhile, it is
  never handed out early.
- The list of the whole volume: 30 s on the test Mac; at 50M entries about 30 min at the same
  rate, which is its `inventoryTimeout`. A list that times out fails closed (the number waits,
  the next list 10 min later).
- One walk serves every waiting number, so N releases at once cost one walk, not N.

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
- A failed step keeps the number, through `Remove` and through the check before a new chat
  (`TestAFailedStepKeepsTheNumberWhenAChatIsRemoved`, `TestAFailedStepKeepsTheNumberFromANewChat`).
- Waiting numbers are tried at spaced times, a full Mac refuses a new chat at once, and
  `machine accounts` tells the three states apart (`TestRetriesOfANumberAreSpaced`,
  `TestAFullMacRefusesANewChatAtOnce`, `TestMachineAccountsTellsTheThreeStatesApart`).
- What a removed chat left in shared places goes, a second name of a file is closed and
  emptied, and a link is not followed (`TestARemovedChatsFilesGoFromThePlacesOthersReach`,
  `TestTheWalkLeavesTheFilesOfOthers`).
- A file moved past the walk is found by the check (`TestAFileMovedPastTheWalkIsFoundByTheCheck`);
  a walk that runs out of time goes on where it stopped
  (`TestAWalkThatRunsOutOfTimeGoesOnWhereItStopped`); one walk serves every waiting release
  (`TestOneWalkServesEveryWaitingRelease`); a try that got further is followed soon
  (`TestATryThatGotFurtherIsFollowedSoon`).
- A walk that cannot look everywhere keeps the number waiting
  (`TestAWalkThatCannotLookEverywhereKeepsTheNumberWaiting`, `TestAFolderTooDeepCouldNotLook`).
- Folders open to everybody elsewhere are walked, from a list newer than the chat; a failed list
  clears nothing (`TestAFolderOpenToEverybodyElsewhereIsWalkedToo`,
  `TestTheOpenFoldersAreListedAfterTheChatStarted`,
  `TestAListThatFailedClearsNothingAndWaitsToTryAgain`,
  `TestAPlaceLeftOutIsLeftOutUnderEveryPath`).
- Flags are cleared before delete, in shared places and in the chat folder (darwin, as root:
  `TestWhatAUserLockedGoesWithTheWalk`, `TestAChatFolderGoesWithWhatItsUserLocked`); the walk
  runs at background priority (`TestTheSweepThreadReadsAndWritesAtTheLowestPriority`).
- Live proof on the test Mac as listed in the checklist below.

## Checklist (open)

- [ ] Live proof on the test Mac: plant cron, at, a launchd job and a background process in one
      chat; end it; the next chat on the same number finds none
- [ ] Live: a leftover the clear cannot remove makes the number wait, then retires it; the next
      chat gets a different number; `machine accounts` shows the states
- [ ] Live: files left in places open to every user are cleared; a mounted disk image is unmounted
- [ ] Live: kept folders refuse a marker written by the chat user
- [ ] Live: a waiting number recovers once its leftover is gone
- [ ] Live: uninstall removes what SAM wrote to the deny lists of cron and at
- [x] Measure the walk and the list of the whole volume on the test Mac (table above)
- [ ] Live: files with flags set, in the home and in a shared place, go with the release
- [ ] Live: `machine accounts` shows the last walk and the count left out by macOS
- [ ] Task-completion-validator re-review; final full security review on the final diff

## What the check before a new chat does after a failed release

A failed release keeps the number taken, so no fresh claim reaches it until the release
succeeds or the number is retired. The check before a new chat is a second net for
something left after a release that passed (for example a file written between the check
and the next claim); it retires that number at once.
