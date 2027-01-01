# Own Mac: sign SAM's workspace agent with the hardened runtime

## Closed on 1 January 2027

Merged as #3353 (https://github.com/raphaeltm/simple-agent-manager/pull/3353). **Not recorded as done:** the two live checks still open
below. The rented test Mac was deleted on 31 December 2026, so they were closed without them.
The owner confirmed closing it.

## Problem

On a person's own Mac, each chat's workspace agent (`vm-agent`, started by the machine service as
the chat's own account) holds its workspace's credentials. macOS gives a program's memory its
protection when the program is signed with Apple's hardened runtime and no entitlements. SAM should
sign its agent that way on every Mac, and refuse to run a chat's agent signed otherwise. Follow-up of idea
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
- [x] `update` signs `vm-agent.next` before its version check, so the file tried is the file
      installed; a signing failure is tried again at the next renewal, as a download that does not
      run is.
- [x] Service start signs the installed binary when it is not signed so (`hardenInstalled`, a
      signed copy renamed over it); a failure is logged and chats then refuse.
- [x] When the service signed the installed program at its own start, it ends so that the service
      manager starts it again from the signed program (found live: after an update installed by an
      older service, the service process itself ran without the runtime until its next start).
- [x] That restart is bounded (`signAtStart`): only once the file checks as signed after signing,
      and at most once per hour (`signedRestartPause`, a record in the state folder). A failed
      signing, a signing that leaves the file unsigned, or a file put back unsigned before every
      start leaves the service running; chats are still checked and refused at their start.
      Tests drive 20 starts with the file reverted each time (one restart) and both failures (no
      restart, chat refused); each guard proven discriminating by removing it.
- [x] Review round on bab51edb3: tests for a record that cannot be written (no restart) and for a
      garbled or future-dated record (one restart, then bounded again), both proven discriminating;
      a record read error is logged; comments corrected; the rollback limit restored in the docs.
- [x] CodeRabbit round on f84d62314: the Mac test accepts an unsigned test program (Intel) as not
      hardened; the docs say protection begins when a workspace's agent next starts, not at a chat's
      stop and resume, and the guide states the rollback limit too.
- [x] `accountLauncher.Start` checks the program at every start of a workspace's agent, signs the
      installed program again when the check fails (`ensureHardened`), and checks once more just
      before handing it over; a program that still fails is refused with the reason.
- [x] The agent's own refusal at start is the chat's start error (`agentRefusal` in the slot start).
- [x] The agent sets its core file limit to zero and confirms it (`HardenProcess`).
- [x] Review fixes: the signed file is flushed to disk, a short signature read is an error, one
      signing at a time, and the installed program changes (update, undone update, signing at a
      chat start) only under one lock; only the agent's own record of its refusal (`msg` "Failed to
      start", error "refusing to start: …", JSON or text) becomes the chat's reason; the second
      check comes before the hand-over pipe is opened.
- [x] Tests for the call sites: a slot start ends with the agent's refusal (`awaitAgent`); a chat
      start signs the installed program again before it refuses (`signInstalled` replaced in the
      test); a forged refusal line does not count. Each proven discriminating by removing the
      guard.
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
      account were refused a debugger and a read port, and so was root.
- [x] Live: sleep and wake (new agent process, SAM tools answered), service restart (SAM tools
      answered after it)
- [x] Live: the signed service installs a newer release and signs it (staging, release `3fe04ab5` to
      `f5492dfb`: the installed program is `adhoc,runtime` with no entitlements, the new service runs
      with the hardened runtime)
- [x] Live (release `f5492dfb`, Developer mode on only for each check and off again, confirmed): the
      chat's agent logs that it runs hardened and writes no core file; the chat's own account sent its
      agent SIGABRT and then SIGSEGV: no core file, no crash report anywhere, a new agent started and
      the chat answered through SAM tools; `heap` and `leaks` as the account report the agent is not
      debuggable and show only its read-only memory, `vmmap` shows only its memory layout. These
      tools gave the same answer for a test program without the runtime, so the debugger and
      read-port refusals are the deciding evidence; a Go program writes no core file on these
      signals by default either, so the zero core limit rests on the agent's check (its log line
      and `harden_darwin_test.go` on a real Mac).
- [x] Live: a program that cannot be signed again (signature without the runtime, file made
      immutable) refuses the chat, with the reason on the task; once it can, the next chat start signs
      it and the chat answers.
- [x] Live inventory of what runs under the chat accounts and as SAM's service, with code signing flags.
- [x] Docs: own-machine page and security architecture.
- [ ] Live on the final head: a fresh install (service hardened on its first start, first chat
      answers, kernel flags) and an update that gets undone (which program is left, whether it is
      hardened, whether the next chat starts or is refused with the reason on the task).
- [ ] Live: the bounded restart (file signed without the runtime before two starts in a row: one
      restart, then the service runs on).

## Acceptance criteria

- Every per-chat agent on a Mac runs signed with the hardened runtime and no entitlements, after a
  fresh install, an update from an older service, and an undone update to a release that has this
  change. Verified live: the update from an older service, and every chat start (which signs the
  installed program again when needed). A fresh install and an undone update are to be run live
  before merge. (An update undone to a release from before this change does not sign the
  program, so the Mac runs without it until it updates again.)
- The service's start-up signing never puts it in a restart loop.
- The agent runs with a core file limit of zero.
- A binary signed otherwise does not start as a chat's agent, and the reason is recorded.
- No change on Linux.
