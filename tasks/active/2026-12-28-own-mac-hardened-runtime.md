# Own Mac: sign SAM's workspace agent with the hardened runtime

## Problem

On a person's own Mac, each chat's workspace agent (`vm-agent`, started by the machine service as
the chat's own account) holds its workspace's credentials. SAM ships the binary as Go's linker
signs it: ad hoc, without Apple's hardened runtime. macOS gives a program's memory its protection
when the program is signed with the hardened runtime and no entitlements. SAM should sign its agent
that way on every Mac, and refuse to run a chat's agent signed otherwise. Follow-up of idea
01MAXAHEFM7GTP8V7VBYKQZ26A (local SAM tools proxy, PR #3341).

## Research

- `machine/command.go` `installSelf` copies the running binary to `/opt/sam/bin/vm-agent`.
- `machine/run.go` `update` downloads `vm-agent.next`, checks its version and the lock, then
  `replaceBinary` (`trial.go`) puts it in place and keeps `.previous` for `undoUpdate`.
- An update is installed by the version before it, and `undoUpdate` restores `.previous`: neither
  of those signs, so the service must also sign at its own start.
- `machine/accounts.go` `accountLauncher.Start` starts each chat's agent as `_samwsN`.
- `main_credentials.go` `protectControlPlaneCredentials` already hardens standalone agents on Linux
  (non-dumpable) and logs and continues on failure; on a Mac it did nothing (`harden_other.go`).
- Nothing checks the binary's digest after install (the lock runs `machine lock-check`, the update
  compares `machine version`), so re-signing changes nothing else.
- The condition is "the kernel runs the chat's agent with the hardened runtime". Signals: the
  running process's code signing status (`csops`, `CS_RUNTIME`, no `CS_GET_TASK_ALLOW`) and the
  file's code directory flags (`CS_RUNTIME`, no entitlement slots).

## Checklist

- [x] `hardenBinary`: `codesign --force --sign - --options runtime`, `codesign --verify --strict`,
      then the file check. Mac only.
- [x] `installSelf` signs the copy before putting it in place.
- [x] `update` signs `vm-agent.next` before the lock check and `replaceBinary`; a failure counts as
      a failed trial.
- [x] Service start signs the installed binary when it is not signed so (`hardenInstalled`, a
      signed copy renamed over it); a failure is logged and chats then refuse.
- [x] `accountLauncher.Start` refuses a binary that fails `checkHardenedFile`, with the reason.
- [x] `childenv.HardenProcess` on darwin reads the process's own status; on a Mac the agent does
      not start without it (`HardeningRequired`).
- [x] Unit tests: accepted, refused (as built, ad hoc only, unsigned, entitlements, not Mach-O,
      missing), malformed signatures, no-op off a Mac; both refusal checks proven discriminating.
- [x] Mac tests (run on a real Mac): reader agrees with codesign before and after signing; the
      hardened test binary runs; the kernel's verdict follows the signature.
- [x] Live on a Mac (staging, release `3fe04ab5`, Developer mode on only for each memory check and
      off again, confirmed with `-status`): the Mac's service updated itself from the previous release
      and signed the installed program at its start (flags `adhoc,runtime`); a new chat called SAM
      tools and ran a shell command; against its real agent, the chat's own account and another
      account were refused a debugger and a read port, and so was root; a control in the same run (the
      same test program unsigned) was read by the account and by root, its hardened copy refused like
      the agent.
- [x] Live: sleep and wake (new agent process, SAM tools answered), service restart (SAM tools
      answered after it)
- [ ] Live: the signed service installs a newer release and signs it (next staging deploy)
- [x] Docs: own-machine page and security architecture.

## Acceptance criteria

- Every per-chat agent on a Mac runs signed with the hardened runtime and no entitlements, after a
  fresh install, an update from an older service, and an undone update.
- A binary signed otherwise does not start as a chat's agent, and the reason is recorded.
- No change on Linux.
