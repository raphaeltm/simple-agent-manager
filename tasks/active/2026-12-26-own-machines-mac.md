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
- `/usr/bin/git` asks `xcrun` first, which takes 20 to 35 seconds for a user without its cache. The
  machine fills the cache once and each chat gets a copy.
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
- [ ] Staging: join a real Mac with the command, a real chat builds and tests an iPhone app, sleep and
      wake, archive, remove, uninstall
- [ ] Reviews, video, merge

## Acceptance criteria

- [x] A Mac with Apple silicon joins with the same command as a Linux machine (`machines.test.ts`,
      `machine-install-script.test.ts`)
- [x] A chat keeps its folder, user and ports when it wakes (`accounts_test.go`)
- [ ] A chat cannot read the owner's files, another chat's files or SAM's key (live test)
- [ ] No process of a sleeping chat is left; nothing of a deleted chat is left (live test)
- [ ] A chat on staging builds and tests an iPhone app on a Mac

## First run on a real Mac (2026-12-26, about 20:10 UTC)

M2, 8 cores, 16 GB, macOS 26.7.5, Xcode 26.5, the iOS 26.5 Simulator and `/usr/local/bin/xcodegen`
installed, no Homebrew.

- `TestAccountsOnARealMac` passes (73 s) after two fixes. A user gets a fixed `GeneratedUID` when it is
  created, because macOS refuses to change it later and keeps one protected folder per id under
  `/private/var/folders`. That folder cannot be deleted by anybody, so its refusal is tolerated there only.
- The block on the cloud's metadata address is tested against a fake server and was proven by removing it.
- `testdata/mac/ios.sh` through `SAM_IOS_SCRIPT` builds an app, runs its UI test and starts it in 1 min 45 s.
- Sleep took 0.13 s, wake 1.3 s, the first start of a workspace about 13 s.

Not tried yet: installing the service, joining staging, a real chat, a restart of the Mac, an update with a
chat open, clean-up of a nearly full disk, removal and uninstall.

## Hand-over notes (2026-12-26)

Tested on Linux only so far: unit tests, cross-builds, the publishing scripts, and the reproducible build
of `darwin-arm64`. See above for what has run on a real Mac since. An earlier prototype ran, on branch
`sam/weve-previously-talked-setting-sqd01j` (`packages/vm-agent/internal/machine/`:
`machine_darwin_test.go`, `testdata/mac/ios.sh` builds and UI-tests an app, `testdata/mac/isolation.sh`).

Order: `accounts_live_test.go` first (its comment has the commands), then the same with
`SAM_IOS_SCRIPT` set to the prototype's `ios.sh`, then a real join and chat on staging.

To look at on the real Mac, because Linux cannot show it:

- deleting `Library` of a user that is gone (protected folders, locked files), and simulators in
  `Library/Developer/CoreSimulator` when caches go first
- Xcode with the login shell `/usr/bin/false`, and simulators for a user who never signed in
- `launchctl bootout user/<uid>`, `crontab -u ... -r` for a user without a crontab, `lsof` as the service
- the packet filter rule after a restart, and next to the Mac's own firewall
- the length of the socket path under `run/`
- `/bin/realpath` exists; the file browser lists, opens and downloads files
- the Mac stays awake and comes back after a restart; the service is replaced by an update with a chat open

`internal/server/timeout_diagnostics_test.go` does not compile for macOS. That is older than this work.
