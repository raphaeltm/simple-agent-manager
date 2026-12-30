# Own Mac: clean-up removes an account's cron jobs with the system's own tool

## Problem

When an own-Mac chat account (`_samwsN`) is released or claimed, the clean-up
(`macJanitor.clear` in `packages/vm-agent/internal/machine/accounts_scrub.go`) deletes the
account's scheduled jobs by deleting files under `/private/var/at`. macOS can refuse that delete to
the machine service. The fail-closed check (`macJanitor.leftovers`) then finds the job, so the
number goes to no new chat. That is safe, but the number stays out of use until an administrator
removes the job over ssh.

The system's own tool, `/usr/bin/crontab -u <user> -r`, run by the service as root, removes a
user's cron table without the service deleting the file itself.

## Research findings

- `clear()` runs kill and turnOnAgain, then `scheduled()` (cron table `tabs/<name>`, and files the
  user owns in `jobs/` and `spool/`), then `os.Remove` on each one found. A refused remove is a
  failed step, and the check decides (`decide()`).
- `hostRun` (= `command` in `launcher.go`) runs a tool under the clear's context and puts the tool's
  stderr in its error.
- `crontab -u <user> -r` exits 1 with "no crontab for <user>" when the user has none, so it can run
  for every clear.
- at jobs: no system tool removes one user's at jobs. The man page of `atrm` names job numbers
  only, but Apple's `at.c` also matches a job's file name, and the clear already lists the user's
  files in `jobs/` (`ownedIn`). So the clear could run `atrm` for each job it found as the user's.
  Corrected 2026-12-30 after the task-completion review: the first version said no tool could do it.
  Whether the clear does this depends on whether an account can submit an at job on a default Mac;
  the coordinator decides on the live answer.
- The look for a table (`os.Lstat`) could be refused too. The tool must not depend on it. It runs
  every time, and the check decides.

## Design

- `removeCronTable(ctx, name)` runs `/usr/bin/crontab -u <name> -r` on every clear, right after the
  account's processes are ended and before the jobs are listed. It runs whether or not a table is
  seen.
- If the tool fails, the clear looks for the table. It logs a warning (user and the tool's error)
  unless the table is plainly absent. A refused look is not treated as "none".
- The tool's failure is not a failed step. What it leaves, the existing check finds, and keeps the
  number from the next chat.
- The tool has its own bound (`cronToolTimeout`, 10 s), so a hang leaves the clear's time to the
  steps and the check. The warning carries the look's error too.
- Unit tests never run the computer's clear tools: `stubTheKernel` stubs `hostRun`.
- No new privilege, and no Full Disk Access: the service already runs as root.

## Arithmetic (rule 81)

There is no count bound. One tool run per clear, under the clear's own context, like `ipcrm` and
`diskutil` there. A release or claim gains one short process start.

## Checklist

- [x] `removeCronTable` in `accounts_scrub.go`, called from `clear()`
- [x] Tests through the real entry points (`accounts_crontab_test.go`): release and claim with a
      table the service may not delete; no table (no log); the tool fails (number held, warning
      logged with the user); the look is refused (the tool still runs, the number waits, neither
      given nor retired; logged only when the tool failed)
- [x] `TestTheRealClearRemovesWhatAUserLeft` expects the tool's command
- [x] Mutations: no tool call; tool only when a table is seen; no log; silent on any look error.
      Each turned its intended test red
- [x] Guide: `own-machines.md` says clean-up uses macOS's own `crontab` tool for an account's cron jobs
- [x] Review fixes: guide paragraph moved after the uninstall text; `security.md` updated;
      `hostRun` stubbed for unit tests; own bound for the tool; tests forget the claim's run before
      planting, check the warning line itself, and cover a failing tool on claim and a tool that
      exits 0 but leaves the table. Mutations rerun, including the tool skipped on a refused look
      and the warning without the user; each turned its intended test red
- [ ] Machine package passes on its own (passed at 8fb0958d2, 257 s; rerun after the review fixes)
- [x] Reviews (go-specialist, security-auditor, test-engineer, task-completion-validator): no
      CRITICAL; findings addressed above. at jobs pending the coordinator's decision
- [ ] Combined staging2 tree, deploy, live on the Mac: a throwaway cron table for a released
      account is removed by the clean-up, and its number goes to the next chat

## Acceptance criteria

- A released or claimed account's cron table is gone after clean-up, even where the service may not
  delete it itself, and the number is given to the next chat.
- If the tool fails, the number is held, and the log names the user and the tool's error.
- If the look for a table is refused, the tool still runs, and the number waits.
