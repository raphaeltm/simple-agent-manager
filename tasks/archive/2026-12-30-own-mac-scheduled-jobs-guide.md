# Own Mac: what the guide says about an account's scheduled jobs

## Problem

The own-machines guide and the security page said that SAM deletes a chat account's `cron` and
`at` jobs when it clears the account. On a Mac, macOS refuses that to the machine service.

## What was planned first, and why it is not shipped

The first version of this PR had the clean-up remove the jobs with macOS's own tools: `crontab -u
<user> -r` run as root, and `atrm` run as the account. Tested on staging2's own Mac (macOS 27.3,
agent 7fd2e130ae58, 2026-12-30), both were refused with "Operation not permitted": the service has
no Full Disk Access, and SAM does not ask for it. The code change was reverted on this branch.

## What was seen on the Mac (2026-12-30)

- A chat's own processes (a Claude Code hook in a fresh chat, run as the chat's account, a child of
  the machine service) cannot make a scheduled job: `crontab` and `at` answer "Operation not
  permitted", and a job file in the account's own `LaunchAgents` folder cannot be loaded into its
  launchd domain, so it never ran.
- Only an administrator session (ssh) can make one for a chat's account.
- Such a job keeps the account's number waiting. After an hour of tries that all found it, the
  number was retired, with its reason in `machine accounts` (16:47:56Z).
- An administrator cleared it with `sudo crontab -u _samwsN -r` or `sudo atrm` (job number from `sudo atq`), then deleted
  the number's note in `/opt/sam/state/clearing/` or `/opt/sam/state/retired/`.
- A chat whose account holds such a job when it goes to sleep stays on "stopping" until a try finds
  the job gone, or for about an hour, until the number is retired; then it finishes going to sleep
  and keeps that number (read from code: `settle` and `retire`, and the doc review).
- Inferred, not seen: a chat whose agent outlives a service restart is no longer the service's
  child; that case was not tested.

## Checklist

- [x] Revert the code and tests on the branch (no force-push), so the PR is docs-only
- [x] Guide: a chat cannot schedule a job on a Mac; SAM cannot remove one and does not need the access
- [x] Guide: an administrator's job holds the number, retires it after an hour; the commands to clear it
- [x] Guide: a chat stuck on "stopping" for that reason
- [x] Security page: correct "deletes its jobs for `cron` and `at`" on main
- [x] Search main for other claims that SAM removes an account's scheduled jobs on a Mac (none other)
- [x] After #3387 merged: drop its guide sentence that a job "the chat scheduled with `cron`" can still start while it sleeps (a chat cannot schedule one)

## Acceptance

- The guide and security page say only what was seen or what the code does.
- No code change in the PR.
