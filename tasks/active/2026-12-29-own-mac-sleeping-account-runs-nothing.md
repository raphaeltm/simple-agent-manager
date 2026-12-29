# Own Mac: a sleeping chat's account runs nothing

## Problem

A sleeping chat on an own Mac keeps its user account and its files. Going to sleep ends every process
of the account and takes it from launchd (`kill`, `accounts.go`). On 2026-12-29 the staging2 Mac
showed macOS helper processes running as a sleeping chat's account minutes after it went to sleep.
What starts them is not yet known.

## Research

- `slotManager.tidy` (`keeping.go`) runs only after a successful renew with SAM (`renewAndUpdate`,
  every 2 minutes, `run.go`), not on the heartbeat. A check there would stop whenever SAM cannot be
  reached, and would share `tidying` with long walks of kept files. The check gets its own loop,
  started by `keep` (`slots_settle.go`), which needs no answer from SAM.
- `processesOf` (`accounts_processes.go`) lists the processes with an ID in any of the three places
  from one `sysctl`, without side effects. `kill` ends the account fully (launchd's stops, every-ID
  kill), and is what sleep runs.
- A wake moves the files to the next workspace under the sleeping slot's lock (`continueFiles`), and
  the woken chat then runs in the same account.

## Checklist

- [x] `accountLauncher.Quiet`: list the account's processes; only when there are any, end the account
      with `kill` (no launchd call per pass when nothing runs).
- [x] `slotManager.keepQuiet`: its own loop every 15 s (`slotCheckInterval`), started by `keep` before
      SAM answers; each slot under its own lock, after re-checking it still sleeps.
- [x] Log what ran (pid and the kernel's short program name), so the trigger can be traced.
- [x] Tests: helpers of a sleeping account ended through `keep` with SAM never answering; nothing asked when
      nothing runs; a running chat is not ended; a wake during the check waits for it and its chat runs
      on; a slot that is not asleep is left alone. Each guard removed once, the intended test red.
- [x] Darwin: the kernel list carries the program name (run on the Mac).
- [x] Docs: own-machines guide, "When a chat sleeps".
- [ ] Live on the Mac: a chat sleeps; its account holds no process 10 minutes later, also across a
      service restart; the log names anything that was ended.

## Acceptance Criteria

- [ ] Ten minutes after a Mac chat sleeps, no process has its user ID as real, effective or saved ID.
- [x] A chat that wakes is never ended by the check (test with controlled ordering).
- [x] Anything ended is in the machine log with its program name.
