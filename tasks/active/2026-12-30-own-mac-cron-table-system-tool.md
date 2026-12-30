# Own Mac: clean-up removes an account's scheduled jobs with the system's own tools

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
  The coordinator made this depend on a live fact: a check on the staging Mac (2026-12-30) showed
  that an at job can belong to a chat's account. So the clear removes at jobs too (`removeAtJobs`).
- `atrm` accepts any name as job number 0 as well, so as root it could match a job of another
  user. It runs as the account instead (`runAs`), so its own owner check limits it to that
  account's jobs.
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
- `removeAtJobs(ctx, name, id, found)` runs after the jobs are listed: `/usr/bin/atrm <file name>...`
  for each file in `jobs/` that the listing found as the user's and that is named as at names a job
  (queue letter and 13 hex digits), as the account (`runAs`: its uid and gid, `/` as working
  folder, a fixed `PATH`). Names go 256 to a run (`atToolBatch`), under one 30 s bound for
  all (`atToolTimeout`); a run that would start after the bound is not started. A failure is logged with the user; what is left, the clear tries to delete
  next and the check finds. Unlike cron, this needs the listing: if the folder cannot be read, the
  number waits as before.
- `fileOwner` is the owner lookup behind `ownedIn`, so tests can plant job files as the chat's user.
- No new privilege, and no Full Disk Access: the service already runs as root.
- Both tools live in `accounts_schedules.go`, split from `accounts_scrub.go` to keep it under
  500 lines.

## Arithmetic (rule 81)

cron: no count bound, one `crontab` run per clear, at most 10 s (`cronToolTimeout`).

at: `atToolBatch` = 256 names per `atrm` run, all runs within `atToolTimeout` = 30 s. `atrm` reads
`jobs/` once per run and compares each entry with each name given. The outer probable limit is
10,000 jobs from one account: 40 runs, each comparing 10,000 entries with 256 names (about 2.6M
string compares, milliseconds), so a few seconds in all, mostly process starts. At 100,000 jobs
(400 runs, each scanning 100,000 entries), the 30 s bound can run out. What is left stays found,
the number waits, and each later try (1, 2, 4, 8, 16 min, then every 30 min;
`SAM_ACCOUNT_CLEAR_RETRY_MAX`) removes more, because removed jobs are gone. A number whose leftover
every try for an hour found is retired (`SAM_ACCOUNT_CLEAR_RETIRE_AFTER`). That hour holds six
tries (at 0, 1, 3, 7, 15 and 31 minutes). Estimated at a few hundred milliseconds a run, each try
removes some tens of thousands of jobs, so 100,000 jobs go within the hour; many more would retire
the number, which then needs an administrator, as every number did before this change.

## Checklist

- [x] `removeCronTable` in `accounts_schedules.go` (split from `accounts_scrub.go`), called from `clear()`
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
- [x] at jobs (coordinator's option b): `removeAtJobs` with tests through release and claim
      (`accounts_atrm_test.go`): 300 jobs (more than one batch) removed in one clean-up in two runs;
      no jobs, no run; only the user's own, job-named files in `jobs/` go to atrm (another user's
      job, an odd name, the user's spool output are not given); atrm fails or exits 0 and leaves
      them: the number is held, failure logged with the user. Mutations: no atrm call; no name
      filter; no folder filter; no batching; no log. Each turned its intended test red
- [x] Sleep (coordinator, 2026-12-30): a sleeping chat's account kept its table, so a per-minute job
      could still run between the 15 s sleep checks. Sleep runs the same `clear` as release
      (`release(keep=true)`), so `crontab -r` already runs on sleep and the table is not restored on
      wake. Test through `RemoveKeepingFiles` (sleep case in
      `TestACronTableTheServiceMayNotDeleteIsRemovedByTheSystemTool`); guide and `security.md` say so
- [x] A clear at sleep that fails (coordinator, 2026-12-30): `RemoveKeepingFiles` returns the error,
      so `slotManager.remove` returns before `keepFiles`. The chat's files stay; SAM keeps asking for
      the stop, so the chat shows "stopping" and a wake is refused until a try ends clear (seen live on
      the old build, tester, 16:00Z-16:05Z). The next try that works finishes the sleep, and the chat
      wakes with its files: `TestASleepWhoseClearFailsKeepsTheFilesAndFinishesOnTheNextTry` (through
      the HTTP deletion entry point; red when the removal error is ignored). Guide: what to do when a Mac
      chat stays on "stopping"
- [x] Second review round (go-specialist, security-auditor, test-engineer), no CRITICAL or HIGH:
      atrm runs as the account (`runAs`; the test fails if it runs as anyone else); no run starts
      after the bound; a failed batch does not stop the next; atrm failing is not a failed step;
      both tools' bounds asserted; queue letters vary; the remove loop reports the first refusal
      and a count; comments name atrm
- [ ] Combined staging2 tree, deploy, live on the Mac: a throwaway cron table for a released
      account is removed by the clean-up, and its number goes to the next chat; a throwaway at job
      of a released account is removed when that number is cleared. First, on the old build, show
      that the clean-up alone leaves both and the numbers wait. A per-minute job writing to a marker
      stops after the chat is deleted, and after a chat sleeps (marker watched 3+ minutes)

## Acceptance criteria

- A released or claimed account's cron table is gone after clean-up, even where the service may not
  delete it itself, and the number is given to the next chat.
- If the tool fails, the number is held, and the log names the user and the tool's error.
- If the look for a table is refused, the tool still runs, and the number waits.
- An account's at jobs are removed by `atrm` on release and claim; if they stay, the number is held.
