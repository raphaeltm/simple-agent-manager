# Your own machines: Macs

Step 4 of idea 01KY7M8N1RBC4ZV6ZKSNG878B3. Steps 1 to 3: Linux machines (#3289), the "Add a machine"
screen (#3290), sleep and clean-up.

## Problem

People want agents to build iPhone apps. Apple's tools run only on macOS and not in a container, and
the service for people's own machines ran only on Linux.

## Decisions (Raphaël)

- A hidden user account per chat on a Mac, containers on Linux. No Docker on a Mac.
- Two chats that want the same port on a Mac clash. That is accepted.
- Sleep, wake and clean-up as on Linux: stop at once, keep the files, wake on the same machine, delete
  after seven days or when the disk is 80% full. Rebuildable files go first.

## Findings

- Xcode runs Swift macros in a sandbox, and macOS refuses a sandbox inside a sandbox, so there is no
  Seatbelt profile around a chat. The boundary is that between two users.
- `/usr/bin/git` asks `xcrun` first, which takes 13 to 35 seconds for a user without its cache. The
  machine fills the cache once and each chat gets a copy. The cache is in the user's folder below
  `/private/var/folders`, not in `TMPDIR`; the first version copied it to the wrong place.
- A background service on macOS has fewer rights than root over SSH. It can make users, not delete them,
  and not delete `Pictures` and a few folders in `Library`. So accounts are emptied and used again.
- Every user may give a file of root a second name. Root must not hand over files by path.
- Ports are every user's. A chat's agent listens on a socket in the chat's own folder, and the service
  asks macOS which user listens there.
- macOS has no control groups. Everything of a user is ended by user id, after `launchctl bootout`, or
  launchd would start the user's own services again.
- A woken chat has a new workspace id. On Linux its folder is mounted at a fixed path. On a Mac the
  path is what it is, so the chat keeps a number, and the slot's directory is a link to that folder.
- BSD `find` and `stat` cannot print what the file browser asks for, and five of the programs it runs
  are in `/bin`.
- Intel Macs get no new macOS versions. Only Apple silicon is supported.

## Checklist

- [x] `packages/vm-agent/internal/machine`: launcher for accounts, launchd service, facts, connector
      archive, Node for macOS, kept awake
- [x] `packages/vm-agent/internal/server`: command paths, file list and facts, backup without `Library`
- [x] Caches that go first include Xcode's build output and simulators
- [x] API: a Mac joins, connector for Macs, install script; Intel Macs are refused
- [x] Every path that publishes the agent publishes `darwin-arm64` too, and it builds reproducibly
- [x] Screen texts, help pages, security page
- [x] Live test on a real Mac (`accounts_live_test.go`), with an iPhone app built in a chat's account
- [x] Staging: join a real Mac with the command, a real chat builds and tests an iPhone app, sleep and
      wake, archive, remove, uninstall
- [x] Reviews (the video of the final commit, CodeRabbit and the merge are recorded in PR #3293)

## Acceptance criteria

- [x] A Mac with Apple silicon joins with the same command as a Linux machine (`machines.test.ts`,
      `machine-install-script.test.ts`)
- [x] A chat keeps its folder, user and ports when it wakes (`accounts_test.go`)
- [x] A chat cannot read the owner's files in a home folder that is closed to other users, another chat's files or SAM's key (`accounts_live_test.go`)
- [x] No process of a sleeping chat is left; nothing of a deleted chat is left (`service_live_test.go`)
- [x] A chat on staging builds and tests an iPhone app on a Mac

## First run on a real Mac (2026-12-26, about 20:10 UTC)

M2, 8 cores, 16 GB, macOS 26.7.5, Xcode 26.5, the iOS 26.5 Simulator and `/usr/local/bin/xcodegen`
installed, no Homebrew.

- `TestAccountsOnARealMac` passes (73 s) after two fixes. A user gets a fixed `GeneratedUID` when it is
  created, because macOS refuses to change it later and keeps one protected folder per id under
  `/private/var/folders`. That folder cannot be deleted by anybody, so its refusal is tolerated there only.
- The block on the cloud's metadata address is tested against a fake server and was proven by removing it.
- `testdata/mac/ios.sh` through `SAM_IOS_SCRIPT` builds an app, runs its UI test and starts it in 1 min 45 s.
- Sleep took 0.13 s, wake 1.3 s, the first start of a workspace about 13 s.

## With the service installed (2026-12-26, about 22:30 UTC)

`TestServiceOnARealMac` installs the service with the command a person runs. launchd's rights showed what
SSH had hidden; the findings above are the result. It covers install, the file browser, an update and a
crash with a chat open, an iPhone app, sleep, wake, a full disk (caches go first, then chats), what the
next chat with the same account can read (nothing), and uninstall. By hand: after a restart of the Mac
the service was up 13 s after boot, with the packet filter rule, and the chat came back with its files.

Run again at 22:40 UTC with the last code (299 s, passes). The chat's commands now run with launchd's
rights too, because what the test started over SSH could do more than a chat (cron jobs, more shared
folders). That showed:

- A file the chat locked (`chflags uchg`) in its temporary folder kept it from going to sleep. Fixed in
  `accountLauncher.Remove`.
- `crontab` and `at` are refused to a chat, so there is nothing of them to delete.
- `security create-keychain <name>` is refused, because a service's default place for keychains is the
  Mac's own. With a full path in the chat's home folder it works.
- OpenCode had no installer for macOS. A Mac gets OpenCode's own signed build of the version SAM patches
  for Linux, without the patch for messages during a turn. Antigravity, Vibe and Amp are refused with a
  clear message, and the help page says so.

## What to look at on the real Mac (all done, except staging)

- deleting `Library` of a user that is gone (protected folders, locked files), and simulators in
  `Library/Developer/CoreSimulator` when caches go first
- Xcode with the login shell `/usr/bin/false`, and simulators for a user who never signed in
- `launchctl bootout user/<uid>`; cron jobs (refused, see above); who listens on a socket (the kernel says)
- the packet filter rule after a restart, and next to the Mac's own firewall
- the length of the socket path under `run/`
- `/bin/realpath` exists; the file browser lists, opens and downloads files
- the Mac stays awake and comes back after a restart; the service is replaced by an update with a chat open

`internal/server/timeout_diagnostics_test.go` does not compile for macOS. That is older than this work.

## Staging (2026-12-27, about 01:20 to 03:00 UTC)

With a rented M2 Mac and a Linux computer, both added with the command from the screen, in a project's
own compute pool:

- The Mac was online 23 s after the command, the Linux computer after 84 s.
- Claude Code wrote, built and tested an iPhone app in about 4.5 minutes and showed the simulator's
  screenshot in the chat. The file browser showed the source.
- Sleep took about 10 s and left no process (also `accounts_live_test.go`, "no process of a sleeping chat"). Wake took about 20 s, with files, commit, build output and
  the simulator.
- An agent update with the chat open: the chat went on.
- With the kept files aged past seven days the chat woke from its backup in 32 s, pushed, and slept again.
- With the Mac off, a Claude chat and an OpenCode chat each went on on the Linux computer from the backup.
  The Mac deleted its outdated copies when it was back.
- OpenCode refuses its old session after such a move. It starts afresh, reads the conversation and says so.

What these runs showed, all fixed here with a test:

- The first chat of a project vanished from the page after sending (stale list).
- The load average of a Mac counts waiting threads. It was 74 with idle processors, so a second chat was
  refused. The Mac now reports the sum of processor use.
- Docker was asked for on a Mac, and the installer printed the failure.
- An open page stayed on "This session has ended" when a wake went on with a fresh agent.
- Every user of a Mac can read the whole command line of every program. SAM's Git helper gave `curl` the
  chat's secret there, so another chat could have fetched its Git sign-in. It goes through a pipe now. Found
  by recording all command lines during real chats; nothing else of SAM's showed a secret. The environment of
  a program is hidden from other users. The join code went the same way, on Linux too.
- A home folder that is open to every user, as older accounts have, is open to chats too. The install
  command names it and how to close it.

One Xcode project was built for the iPad, where it ran in the simulator, and for macOS. The Mac app started, but
a chat has no desktop, so `open` fails and its window cannot be seen. The help page says so.

The completion check failed once on the promise about home folders, on command lines and on agents nobody
had tried; it passed after the fixes above.

Codex built and pushed a Swift program on the Mac. Gemini CLI started there and reached Google, which
refused: the test account has no credit left (402). Antigravity is refused with the message above.

Left for others, older than this work: `tasks/backlog/2026-12-27-quiet-notice-after-normal-turn.md`,
`tasks/backlog/2026-12-26-starter-prompts-show-repository-address.md`,
`tasks/backlog/2026-12-27-node-deletion-leaves-open-chat-active.md`.
