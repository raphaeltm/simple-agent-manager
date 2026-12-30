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
  from one `sysctl`, without side effects (zombies, and processes whose real and saved IDs are root's,
  are not the account's). `kill` ends the account's processes (launchd's stops, every-ID kill); sleep's
  release runs it as the first step of its clear, then also removes scheduled jobs and the rest.
- A wake moves the files to the next workspace under the sleeping slot's lock (`continueFiles`), and
  the woken chat then runs in the same account.
- Tidy holds the same lock while it walks a sleeping chat's files (`measure`, `dropCaches`) or deletes
  them (`discard`, which ends the account itself). The check must not wait for it, or one large chat
  holds back every other account (review, 2026-12-30).
- Walk speed, for the bound stated in the guide: on the staging2 Mac, 2026-12-30, a walk with a stat of
  every entry over `/Applications/Xcode.app` covered 166,797 entries in 1.9 s (about 87,000 entries/s,
  warm cache). A 1,000,000-entry kept folder is then about 12 s; at a conservative cold-cache 20,000/s,
  about 50 s ("about a minute" in the guide).

## Checklist

- [x] `accountLauncher.Quiet`: list the account's processes; only when there are any, end the account
      with `kill` (no launchd call per pass when nothing runs).
- [x] `slotManager.keepQuiet`: its own loop every 15 s (`slotCheckInterval`), started by `keep` before
      SAM answers; each slot under its own lock, after re-checking it still sleeps.
- [x] Log what ran (pid and the kernel's short program name, the first 20 and the count), so the
      trigger can be traced; an account that could not be ended is an error naming the workspace and
      the account.
- [x] Do not wait for a slot's lock: skip a busy slot until the next pass (`TryLock`, as `settle`).
- [x] Tests: helpers of a sleeping account ended through `keep` with SAM never answering, and one
      started after the first pass ended by the same loop; nothing asked when nothing runs; a running
      chat is not ended; a wake during the check waits for it (gated at launchd's stop, the wake seen
      waiting for the lock) and its chat runs on; a slot that woke since it was listed is left alone
      while another of the list is ended; a busy slot does not hold back another and is checked once
      free; an account that cannot be listed, or whose processes cannot be ended, is logged as an
      error with what ran (not as ended) and the next is still ended. Each
      guard removed once, the intended test red.
- [x] Darwin: the kernel list carries the program name (run on the Mac).
- [x] Docs: own-machines guide, "When a chat sleeps". It states one known limit: a job the chat
      scheduled with `cron` can still start between two checks and run until the next. Removing the
      account's scheduled jobs on sleep is follow-up work (own-Mac clean-up with the system's tools).
- [x] Live on the Mac (staging2, 2026-12-30): a chat slept and its account held no process 10
      minutes later; a chat that slept before the deploy restarted the service was still checked
      after it (a `distnoted` ended and logged); a process started as a sleeping chat's account was
      ended within 5 s and logged with its name.

## Acceptance Criteria

- [x] Ten minutes after a Mac chat sleeps, no process has its user ID as real, effective or saved ID.
- [x] A chat that wakes is never ended by the check (test with controlled ordering).
- [x] What a pass found is in the machine log with program names (the first 20, and the count).

## Deferred (LOW, review 2026-12-30)

Recorded in idea 01MB09A5F6X9S9DDDA9C2W6VCK (note of 2026-12-30): a slot named by another's
`Continues` is not checked until its wake moves the files; a sleeping account found running at a
restart keeps its folder access until it next sleeps; a recheck of the account's user ID in `Quiet`; a
limit on repeated log lines while SAM cannot be reached; one process list per pass instead of one per
sleeping chat; and checking slots in parallel, so that an account that will not end (up to kill's
bound, 30 s) does not delay the accounts after it in the same pass.
