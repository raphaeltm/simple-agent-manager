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
- The control plane retries a failed workspace deletion from 60 s, doubling to 1 h (cumulative 1,
  3, 7, 15, 31, 63 min, then hourly), with 5 s per retry after a 30 s first call. It dead-letters
  after 24 h, except an explicit deletion on an enrolled own machine, which it retries for as long
  as the machine is enrolled.

## Design (decision B, with both security reviews' changes)

1. The final check of the Mac's actual state is the authority. A number goes to a new chat
   only after every clearing step worked and the check finds nothing. The check before a
   new chat runs the same check.
2. Three stored states. A number that is not clear waits (`state/clearing/<n>`: since,
   reason, `found` or `could not look`, attempts, last try). Only something the account itself
   must have made (`leftover`: a process, cron/at job, login-items record, System V object it
   created, mount) retires it (`state/retired/<n>`), once every try for
   `SAM_ACCOUNT_CLEAR_RETIRE_AFTER` (default 1 h, 1 s to 24 h), on release or before a new chat,
   found one, counted from the first that did (`LeftSince`; a wake restarts it). An entry on SAM's
   folders and launchd's turned-off list only hold it. (This item was rewritten after dc53f6218,
   ed73966a4, b567fd518 and the review rounds changed it.) What another account could have put there (an object given to it, mail, a file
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
8. Without Full Disk Access for the service (the setup Raphaël chose), macOS refuses a chat's user a
   job for cron or at and refuses the service its removal; a job left another way holds the number,
   its note saying to remove it as an administrator over ssh. No deny lists (macOS refuses the service
   that write too; found live on 2026-12-29).
9. Jobs a chat turned off in launchd are turned on again through launchd (`turnOnAgain`), at most
   `SAM_ACCOUNT_CLEAR_LAUNCHD_LIMIT` (256); the check asks `launchctl print-disabled` (`turnedOffLeft`):
   any turned off, a line it cannot read, more than the limit, or a label outside reverse-DNS
   characters holds the number. launchd keeps its record with the jobs as turned on.
10. The walk keeps (does not count as stuck) a folder macOS keeps for the user: rmdir EPERM,
    SF_NOUNLINK by lstat, no group/other write, nothing left in it but what the walk left out
    (`keptByMacOS`); counted apart in the record (`kept`). A folder the walk left out because macOS keeps
    it from every program is not removed or taken away.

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

When a chat's number is given up, the release walks every place the chat's user can write besides
its own home, and removes what that user left there, before the number goes to another chat. A
chat that only goes to sleep keeps its number, and with it every file, in the shared places too
(`accountLauncher.RemoveKeepingFiles`, `slotManager.removeFromLauncher`); its check does not look
for files there (`decide(..., withFiles=false)`).

- Where: the shared folders every Mac has, the chats folder, the `/private/var/folders` folders
  of SAM's users, and every folder open to everybody elsewhere on the data volume
  (`/System/Volumes/Data`). That last set comes from a list of the whole volume
  (`sweepInventory.list`, `accounts_sweep_inventory.go`) that began after the release asked, when
  the user's processes had ended. A list that fails clears nothing; the next may begin 10 min later.
- How: one pass for all waiting numbers (`fileSweeper.try`, `sweepPass.run`,
  `accounts_sweeper.go`), through open descriptors, never following a link (`sweepWalk`,
  `accounts_sweep.go`). Each removed file is first closed to all and emptied; flags are cleared
  before delete. A file that could not be closed or emptied keeps its name and the number waits.
  When a chat is released, a folder of its own that still holds other chats' files is taken
  over by the system (root, wheel, mode `0500 | (old & 0005)`, `takenAwayMode`, access list
  removed through the descriptor, `dropACL`); the others keep the read access the folder gave
  everybody and lose the right to add or remove names in it. The folder is recorded
  in `state/sweep-taken.json`, and a later pass removes it once the others' files are gone
  (`tidyTaken`, `removeTakenAway`). A file is opened for writing before its name goes, so a
  second name made just before cannot keep what it holds. Folders deeper than 512 are
  reached again from their root, one folder at a time, and the folders on their way are left
  after them, deepest first (`later`); one deeper than 4,096 is not reached (`sweepDepthLimit`) and the number
  waits.
- The chat folders of the pass's own numbers are walked too (`sweepPass.ownFolders`,
  `sweepWalk.own`, `ownUID`): files of every released user in them are closed, emptied and
  removed as anywhere, also those one released chat put in a folder another released chat opened,
  and so are folders of another released user there. Only the chat folder and the folders of that
  chat's own user stay: its home holds folders macOS lets no service delete, and the release
  deletes them next (`deleteSlotDir`, `vacate`) before the link that holds the number goes. A folder there the walk cannot look into counts as anywhere else. A folder
  macOS keeps even from root in the Library of a chat's home, or such a file with no other name, is
  left out only while that chat's folder, its home and every folder down to it are the chat's own
  and closed to everybody else (`inClosedLibrary`, `refused`), as `vacate` leaves them; otherwise
  the numbers wait, and the note says to close that folder to other users.
- A waiting number's note names the folder or cause that holds it and what to do; `machine
accounts` prints it, and the error of a new chat on a full Mac points there (`noRoom`).
- A folder in which an entry vanished while it was read, or went before its name could go, is
  read again, at most `sweepRelists` (3) times, without going again into the folders it went into. A file of a released user that was moved within the walked places
  makes the pass look again; files of one user moved about hold only that user's number.
- Checks: after the walk, up to `sweepMaxChecks` (5) rounds look again into every folder changed
  since the round before, including the walk's own changes, and into every folder moved since
  then. A round that removes nothing of the released users ends the pass. After the last round
  the numbers wait (not retired). A folder of a released user renamed just before its removal
  counts as missed, so that round proves nothing.
- A pass that runs longer than `sweepPassTimeout` (3 h, `SAM_ACCOUNT_SWEEP_PASS_TIMEOUT`) stops;
  its numbers wait and the next pass takes them up. The list stops after `inventoryTimeout` (2 h,
  `SAM_ACCOUNT_SWEEP_LIST_TIMEOUT`).
- The pass runs in the background to its end; a release's try waits for it at most
  `sweepTryTimeout` (60 s, `SAM_ACCOUNT_SWEEP_TRY_TIMEOUT`, at most the release's 2 min) and is followed after 15 s without counting as a failed try. The walk
  does not start while a step that ends the user's processes failed. The list and the walk run at
  background I/O priority, on the data volume only.
- Fail closed: a folder the walk cannot look into makes every number of that pass wait
  (`could not look`). The only exceptions are folders macOS keeps from root itself (the count
  is in `machine accounts` and `state/sweep.json`) and a short fixed list of places left out.
- A waiting number shows in `machine accounts` with its reason, its state and since when.
- The home lives under the chat's own folder `chats/N`, which goes when the workspace is deleted
  (`deleteSlotDir`, then `vacate` in `layout.go`); flags are cleared there as well.

## Arithmetic for the walk (rule 81)

Measured on the test Mac (macOS 27.3, as root, background priority):

| What was walked                              | Entries | Walk             | Check round |
| -------------------------------------------- | ------- | ---------------- | ----------- |
| Shared places, chats, `/private/var/folders` | 9,425   | 0.59 s           | 0.24 s      |
| 200k-file test tree (warm)                   | 200,600 | ~1.4 s (~140k/s) | 0.25-0.39 s |
| Whole data volume (the list)                 | 873,161 | 28-34 s (~26k/s) | -           |

- Largest tree assumed: a data volume of 50M entries, of which 10M in the walked places (shared
  places, chats, open folders).
- List: 50M at ~26k/s is about 32 min, cold perhaps 2x; `inventoryTimeout` is 2 h.
- Walk: 10M at 26k/s (the cold rate, not the warm 140k/s) is about 6.5 min. A check reads every
  folder again but looks at files only in changed or moved ones: at most the same, so 5 checks
  add at most about 32 min. Worst case from release to a free number: about 32 + 6.5 + 32 = 70 min.
- A walk that does not finish never frees a number early: the number waits, and `machine
accounts` shows "files of the workspace are still looked for", the phase (walk or check N), the
  places done, the entries seen and when the pass began. Other numbers still go to new chats.
- N releases at once share one list and one pass. A release that asks while a pass runs waits for
  the next one: at most two passes, so about 140 min in the worst case. A pass stopped at
  `sweepPassTimeout` (3 h) leaves its numbers waiting for the next pass, so a number never goes
  out on an unfinished pass.
- Re-reading a folder whose entries moved costs at most 3 more listings of that folder;
  the depth limit of 4,096 caps the work of one deep chain.
- A Mac has 1,000 numbers (`accountLimit`). A slow pass holds only the numbers released before it,
  so a Mac runs out of numbers only when all 1,000 are in use or waiting. A waiting number keeps
  its chat's link until its release ends clear, so new chats take other numbers meanwhile, also
  once its next try is due (`TestAWalkThatCannotLookEverywhereKeepsTheNumberWaiting`); the slot
  manager asks for the release again every `slotCheckInterval`, after SAM itself stops asking.
- A hold can last as long as the sleeping chat does; see the sum. For 7 days it holds every
  chat ended in those 7 days: 1,000 numbers last about 140 chat ends a day (fewer by the chats
  running and sleeping), so a Mac with fewer ends a day does not run out; each comes back at the
  first walk after the hold ends. Each such number's note names the folder and what to do;
  `machine accounts` lists them with since when.
- A retired number leaves the walk (`fileSweeper.drop`, from `retire` and `settle`), and no new
  chat gets a number a walk may still delete files of (`covers`, in `claim`).
- A new chat is then
  refused at once with "this Mac has no room for another workspace: N of its 1000 accounts belong
  to workspaces, M wait to be cleared and R are retired" (`noRoom`), which SAM shows as the
  workspace's error.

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
- A file or folder moved past the walk is found by the check
  (`TestAFileMovedPastTheWalkIsFoundByTheCheck`, `TestAFolderMovedPastTheWalkIsFoundByTheCheck`);
  a folder the walk changed is looked into again (`TestAFolderTheWalkChangedIsLookedIntoAgain`);
  others changing folders do not keep it going (`TestOthersChangingFoldersDoNotKeepTheWalkGoing`);
  files still moved after the last check keep the number waiting
  (`TestFilesStillMovedAboutAfterTheLastCheckKeepTheNumberWaiting`).
- The walk goes on after a try stops waiting (`TestAWalkGoesOnAfterATryStopsWaiting`); one walk
  serves every waiting release (`TestOneWalkServesEveryWaitingRelease`); a try that got further is
  followed soon (`TestATryThatGotFurtherIsFollowedSoon`); no walk while the user may still run
  (`TestNoWalkWhileTheUserMayStillRun`).
- A file that could not be emptied keeps its name (`TestAFileThatCouldNotBeEmptiedKeepsItsName`).
- A sleeping chat keeps every file and its other names; only giving up the number removes them;
  the check of a sleep leaves the shared places alone (`TestASleepingChatKeepsItsFilesAndTheirOtherNames`,
  `TestOnlyASleepKeepsTheFilesOfAMacChat`, `TestTheCheckOfASleepLeavesTheFilesInTheSharedPlaces`).
- A full disk on a Mac stops at a discard that waits for the walk
  (`TestAFullDiskStopsAtADiscardThatWaitsForTheWalk`), goes past one that waits for something else
  (`TestAFullDiskGoesPastADiscardThatWaitsForSomethingElse`), and gives up at most `stuckDiscards`
  (2) chats when every removal fails (`TestAFullDiskWithEveryRemovalFailingGivesUpTwoChatsOnAMac`).
  The walk's hold lasts up to the list's bound from the earlier of the walk request and the note
  (`TestADeletionWaitsForTheWalkUpToTheListsBound`), and a restart keeps it when the note says the
  walk was getting further (`TestAfterARestartTheNoteSaysTheDeletionWaitsForTheWalk`). A launcher
  without a walk (own Linux machines) never holds, as on main
  (`TestAFullDiskWithoutAWalkGoesOnPastADiscardThatFailed`).
- A walk that cannot look everywhere keeps the number waiting; a deep folder is still walked
  (`TestAWalkThatCannotLookEverywhereKeepsTheNumberWaiting`,
  `TestAFolderDeeperThanTheWalkGoesIsWalkedToo`).
- Folders open to everybody elsewhere are walked, from a list that began after the release asked;
  a failed list clears nothing (`TestAFolderOpenToEverybodyElsewhereIsWalkedToo`,
  `TestTheOpenFoldersAreListedAfterTheReleaseAsked`,
  `TestAListThatFailedClearsNothingAndWaitsToTryAgain`,
  `TestAPlaceLeftOutIsLeftOutUnderEveryPath`).
- Flags are cleared before delete, in shared places and in the chat folder (darwin, as root:
  `TestWhatAUserLockedGoesWithTheWalk`, `TestAChatFolderGoesWithWhatItsUserLocked`); the walk
  runs at background priority (`TestTheSweepThreadReadsAndWritesAtTheLowestPriority`).
- A chat deleted while it goes to sleep, and a woken workspace whose chat was deleted meanwhile,
  leave no file behind (`TestAChatDeletedWhileItGoesToSleepLeavesNoFileBehind`,
  `TestAWokenWorkspaceWhoseChatWasDeletedMeanwhileLeavesNoFileBehind`).
- A released user's folder that still holds others' files is taken over, for each kind of old
  mode, and goes once empty (`TestAFolderThatKeepsOthersFilesIsTakenAwayAndGoesOnceEmpty`).
- Moves during the walk: a release that asked during the list waits for the next one; a deep
  folder whose way was renamed is looked at in the check; a file renamed within its folder is
  found; a file renamed at every listing keeps the number waiting; files of one user moved
  about hold only its number (`TestAReleaseThatAskedDuringTheListWaitsForTheNextOne`,
  `TestADeepFolderWhoseWayWasRenamedIsLookedAtInTheCheck`,
  `TestAFileRenamedWithinItsFolderDuringTheWalkIsFound`,
  `TestAFileRenamedAtEveryListingKeepsTheNumberWaiting`,
  `TestFilesOfOneUserMovedAboutHoldOnlyItsNumber`).
- A file given another name just before it goes is empty
  (`TestAFileGivenAnotherNameJustBeforeItGoesIsEmpty`); one renamed just before its name goes is
  found (`TestAFileRenamedJustBeforeItsNameGoesIsFound`).
- The walk goes into the released chat's own folder but leaves its folders to the slot manager
  (`TestTheWalkLeavesTheFoldersOfTheReleasedChatsOwnFolderToTheSlotManager`); a file of one chat
  released in the pass in the folder of another goes, and so do its folders there
  (`TestWhatOneReleasedChatMadeInTheFolderOfAnotherReleasedInThePassGoes`); a file in the chat's
  own folder with a name elsewhere is emptied
  (`TestAFileInTheReleasedChatsOwnFolderWithANameElsewhereIsEmptied`); a folder there the walk
  cannot look into keeps the number waiting
  (`TestAFolderTheWalkCannotLookIntoInTheChatsOwnFolderKeepsTheNumberWaiting`); a guarded file is
  left only where nobody else gets at it
  (`TestAFileMacOSKeepsFromTheWalkIsLeftOnlyWhereNobodyElseGetsAtIt`); only below the released
  chat's own folder are the users' folders left, also deep ones
  (`TestOnlyTheReleasedChatsOwnFolderKeepsTheUsersFolders`); a guarded folder in a
  chat's Library is left out only while closed
  (`TestAGuardedFolderInAChatsLibraryIsLeftOutOnlyWhileClosed`; as root,
  `TestAWalkLeavesOutAGuardedFolderOfAChatOnlyWhileItIsClosed`); a pass leaves out folders by
  `protectedIn` for the chat folders (`TestAPassLeavesOutTheGuardedFoldersOfTheChatsLibraries`).
- A number put back in use after it was retired keeps its new chat's files through other
  releases' walks, whether the hour ran out in the release or it was retired already
  (`TestANumberPutBackInUseAfterItWasRetiredKeepsItsNewChatsFiles`); a new chat gets no number
  the walk under way is for (`TestANewChatGetsNoNumberTheWalkUnderWayIsFor`).
- Bounds: a folder listed again is not walked again below
  (`TestAFolderListedAgainIsNotWalkedAgainBelow`); the folders on the way to a deep one are taken
  away too (`TestTheFoldersOnTheWayToADeepFolderAreTakenAwayToo`), deepest first
  (`TestTheFoldersAboveTwoDeepParcelsAreLeftDeepestFirst`); a folder renamed just before it goes
  is missed in that round (`TestAFolderRenamedJustBeforeItGoesIsMissedThisRound`), and so is one
  that moved before it is taken away (`TestAFolderThatMovedBeforeItIsTakenAwayIsMissedThisRound`); a folder whose
  access list stays is not taken away (`TestAFolderWhoseAccessListStaysIsNotTakenAway`); a pass out of time and a folder
  deeper than the limit keep the number waiting (`TestAPassThatRunsOutOfTimeKeepsTheNumberWaiting`,
  `TestAFolderDeeperThanTheLimitKeepsTheNumberWaiting`); a folder with more entries than a batch is
  walked to its end in one walk (`TestAFolderWithMoreEntriesThanABatchIsWalkedToItsEnd`); the clear
  before a new chat, through `Prepare`, only takes the name of a file with others
  (`TestTheClearBeforeANewChatOnlyTakesTheNameOfAFileWithOthers`,
  `TestTheWalkOfTheSharedFoldersBeforeANewChatOnlyTakesTheName`); the walk's bounds keep their
  defaults for a bad value (`TestTheWalksBoundsKeepTheirDefaultsForABadValue`) and are their
  defaults when the service starts with none set
  (`TestTheWalksBoundsAreTheirDefaultsWhenTheServiceStarts`); the clear through `Prepare` walks
  the shared folders below their top level.
- The walks run at background priority, seen from inside the walk of a release (`fileSweeper.try`)
  and of a new chat's clear (`sweepShared`) (darwin: `TestTheWalksRunAtTheLowestPriority`; passed
  on the test Mac at 0e947f566).
- The live build on a Mac refuses to run unless one test is named in full
  (`accounts_processes_live_test.go`; checked on the test Mac at 0e947f566).
- A folder taken away loses its access list (darwin, as root:
  `TestAFolderTakenAwayLosesItsAccessList`; passed on the test Mac 29 Dec 19:18Z, with the three
  other darwin tests, and failed with the access list left; that run predates the later change
  to `takeAway` and `dropACL`; it passed again at 0e947f566).
- Live proof on the test Mac as listed in the checklist below.

## Accepted

- A file moved from one walked folder to another between two check rounds can be missed. The
  window is narrow and the owner accepted it.
- A number retired because something its account made was still there after the bound
  (`settle`) leaves the walk: it never goes out again by itself, so its files reach no later chat.
  An owner who deletes its note brings it back with only the clear of the shared folders before a
  new chat; `security.md` says to do that only once the old chat's files elsewhere are gone. A
  failed step alone never retires a number; the number waits, and the walk runs once the step
  succeeds.

## Checklist (open)

- [x] Decision (coordinator, 30 Dec 03:37Z): a launcher without a walk, on an own Linux machine,
      never holds the full-disk clean-up, exactly as on main
      (`TestAFullDiskWithoutAWalkGoesOnPastADiscardThatFailed`). That own Linux machines mark every
      sleeping chat when every removal fails is main's existing behaviour (idea 01MB2GBY7DR65S63NPK7JJZQJF)
- Found live, not in this PR: an issue with the workspace Stop action on an own Mac (03:13Z),
      given by the coordinator to a separate agent. Deleting that chat afterwards cleared
      everything (03:21Z)

- [ ] Live proof on the test Mac: plant cron, at, a launchd job and a background process in one
      chat; end it; the next chat on the same number finds none. Not shown live in one chat: macOS
      refuses a chat `crontab` and `at` (00:43Z), so nothing can be planted; the turned-off launchd
      job (00:46-00:49Z) and a detached process (02:24-02:28Z) were shown in separate chats
- [ ] Live: a leftover the clear cannot remove makes the number wait, then retires it; the next
      chat gets a different number; `machine accounts` shows the states. Shown: waiting and
      recovery (number 0, 01:38-01:54Z) and `machine accounts` states; three chats at once got
      different numbers. Not shown live on a current build: retiring, which needs a leftover of the
      account's own for an hour (last seen at ca4deb911 with the older rule)
- [x] Live: files left in places open to every user are cleared; a mounted disk image is unmounted
      (01:36-01:54Z at 36144eb2b; 02:26-02:29Z at 378acc802)
- [x] Live: kept folders refuse a marker written by the chat user (probe as a chat account 02:00Z:
      refused in all five open-by-mode folders macOS keeps; a chat cannot make ~/Library/Messages,
      Safari or Mail, 02:33Z)
- [x] Live: a waiting number recovers once its leftover is gone (number 0, 01:54:09Z)
- [x] Live 2026-12-29 (8b989f852): a new chat failed on the deny-list write (no Full Disk Access);
      number 0 waited on macOS's per-user folders (sunlnk). Fixed by 8-10 above.
- [x] Probed under launchd (not ssh, which has wider file access): shared places, the chat's
      var/folders, mail: plant and remove ok; cron tabs/at jobs: chat cannot plant, service cannot
      remove; launchd turned-off record: chat makes it, service cannot delete, `launchctl enable` works;
      kept folders: chat cannot change mode, ACL, flags or xattrs
- [x] Live 2026-12-30 00:43Z (ed73966a4, chat 01MB26CA5RA00AFDQG7GQKV7DY on number 0): crontab
      rc=1 "Operation not permitted", at rc=1 (lockfile refused), writes into tabs and jobs refused,
      both empty; ssh BatchMode to its own account on localhost rc=255 "Permission denied
      (publickey,password,keyboard-interactive)"; launchctl print-disabled/disable/enable for 5202
      (in use), 5204 (account, no chat), 5206 (no account): all refused, no domain, process or record
      appeared for them (checked as root)
- [x] Live 00:46-00:49Z: that chat turned off com.samtest.madeup; after it ended the number was clear,
      and the next chat on 0 saw it `=> enabled`
- [x] Live: number 0 came back from its old note without a hand edit and served two chats
- [x] Live 00:47Z: three chats at once got 0, 1 and 3; the claims of 1 and 3 booted out launchd's
      distnoted processes present before them (34443, 34469) and handed the numbers out; all three
      released clean (no process, no entry, nothing waiting)
- [x] 1 and 3 (retired by this branch's own bug at ca4deb911, two from my probes) brought back by hand
      at 00:42Z with `rm /opt/sam/state/retired/<n>`, per the owner procedure; recorded before and after.
      4 stays retired as the restart/update case
- [x] Live: a chat attaches a disk image; after it ends the forced unmount worked and the number is clear;
      the chat can write in its macOS temp folder (DARWIN_USER_TEMP_DIR) (01:36-01:54Z)
- [x] Live: number 4 stays retired across a service restart and an update, then is brought back by hand
      (updates 01:19, 01:33, 01:47Z; restart 01:56:10Z; note removed 01:56:37Z)
- [ ] Re-review (security-auditor, go-specialist) of b5a48f186..head
- [x] Measure the walk and the list of the whole volume on the test Mac (table above)
- [x] Live: files with flags set, in the home and in a shared place, go with the release (02:27Z, 02:29Z)
- [x] Live: `machine accounts` shows the last walk and the count left out by macOS
- [x] Live: a chat sleeps and wakes with its files and a `git clone --local` copy in /tmp intact;
      after its number is given up, both are gone (chat B, 02:23-02:29Z)
- [x] Live (as root): a folder of a released user that keeps files of others is root's and closed (02:27Z)
- [x] Live: delete a chat's workspace while it goes to sleep, and while it wakes; afterwards no file of it
      anywhere, and the number not handed out before a walk (sleep try 2 02:47Z, wake try 2 02:59Z;
      each try 1 missed the window)
- [ ] Live: guarded folders under `chats/N/home/Library` after an Xcode or simulator chat; can the
      chat's user write there (if so, the number is held or retired by the existing mechanism).
      Shown: a chat cannot make Messages, Safari or Mail itself (02:33Z). Not shown live: an Xcode
      or simulator chat (no Xcode chat run on the test Mac)
- [ ] Live: rerun `TestAccountsOnARealMac` (integration build) on the test Mac. Not run yet: it
      needs SAM's own accounts gone, so it is the test Mac's last step, right before deletion
      (coordinator, 30 Dec); it passed on a real Mac before this change
      (`tasks/archive/2026-12-26-own-machines-mac.md`)
- [x] Live: the integration build without a single named test refuses to run (0e947f566)
- [x] Darwin as root on the test Mac (0e947f566, 7 passed, none skipped): `TestAWalkLeavesOutAGuardedFolderOfAChatOnlyWhileItIsClosed`,
      `TestTheWalksRunAtTheLowestPriority`, and the four darwin tests run at 19:18Z
- [ ] Task-completion-validator re-review; final full security review on the final diff

## What the check before a new chat does after a failed release

A failed release keeps the number taken, so no fresh claim reaches it until the release
succeeds or the number is retired. The check before a new chat is a second net for
something left after a release that passed (for example a file written between the check
and the next claim). Since b567fd518 it follows the release's policy: the number waits with a note,
and retires only past `SAM_ACCOUNT_CLEAR_RETIRE_AFTER` from the first sighting (a process seen once
while it exits retires nothing). A number that waited is tried at most once per new chat and does not
count as one of its three attempts.

## Held by launchd (ed73966a4, b567fd518)

What a chat leaves in launchd's record of turned-off jobs that SAM cannot undo holds the number and
never retires it: a list SAM cannot read, a list longer than `SAM_ACCOUNT_CLEAR_LAUNCHD_LIST_BYTES`
(1 MiB, about 20,000 entries), more than 256 jobs turned off, or a job still off because its name is not
plain (`^[A-Za-z0-9][A-Za-z0-9._@-]{0,254}$`). launchd is asked last; when it is the only finding the
chat's deletion completes and the number waits (rechecked by a new chat's due try once every number below it is in use or waiting). A
sleeping chat keeps its number, so for it nothing is noted. Way back: turn the jobs on; for a list that
is too long, remove the record and restart the Mac (launchd keeps entries in memory after the record
and a bootout, tested 01:02Z). A waiting note never stands before the kill (`endWhatRuns`).
