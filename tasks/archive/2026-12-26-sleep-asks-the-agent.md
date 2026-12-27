# Sleep asks the agent what to keep when something important does not fit

Idea `01MAQ134AW01VY9C4PK344Z2RD`, second part. The first part is #3283
(`tasks/archive/2026-12-25-sleep-keeps-what-matters.md`): conversation, repository work and
`~/keep` are saved first, everything else outside the repository is optional.

## Problem

After #3283 a sleep still fails, and after 3 attempts or 15 minutes falls back to transcript and
Git, when something _important_ is too big:

- a big new file in the repository (a downloaded model, a data dump, a build result);
- old conversations and logs of the harness, which counted as required state;
- a conversation that does not fit, which also cost the repository work.

`~/keep` and attached files that do not fit are left out without anyone being asked. On Instant
the fallback drops the saved repository work completely.

## Research findings

1. `captureWIP` recorded a repository file over the per-file limit as `skipped`, and a bundle over
   the budget as a failure. Both make the save incomplete. → 1, 2
2. `planRequiredSnapshotGroups` treated every file in `~/.claude` / `~/.codex` as required. → 3
3. The conversation is captured first; if it does not fit nothing guarantees the repository. → 4
4. `verifyAndBeginSleepTeardown` (`session-sleep-execution.ts`) is the only place that knows the
   finished save, holds the claim and has just confirmed that the agent is idle. → 6
5. A queued prompt to a sleeping chat wakes it (`resolveVmPromptDeliveryTarget`, `allowWake`). A
   question about a sleep must never do that. → 7
6. An agent's own turn clears the sleep intent and episode
   (`cancelScheduledSessionSleep(..., { preserveCompletedTaskIntent: true })`), so "already asked"
   needs its own durable record. → 6
7. `runSessionSleepFallback` records a recovery point for VM only, and the Instant wake starts
   fresh without the repository. → 9

## Design

Agent (one capture mode, no protocol flag; an older agent behaves as before, an older control
plane ignores the new field):

- [x] 1. A new repository file over the per-file limit is left out and reported as
      `manifest.leftOut` with `important: true`. The save stays complete.
- [x] 2. A bundle over the budget leaves out the biggest files Git has never committed, at most 4
      builds (8 when the repository is saved again without the conversation). Commits and committed
      files, also moved, copied or moved and edited, are never left out. (Git
      recognizes a move while at least half of the contents are the same.) New files under 1/256 of the budget are not
      given up to make room for the conversation.
- [x] 3. When a harness file is named after the current session, only that conversation and small
      harness files are required; other harness files of 8 MiB or more are optional.
- [x] 4. If the conversation and the repository cannot both be saved, the repository is saved.
- [x] 5. `~/keep` and attached files that did not fit are `important` and listed first.

Control plane:

- [x] 6. A complete save of an unattended (`normal`) sleep that left out something important which
      the agent was not asked about before: release the claim, record the question
      (`session_snapshots.sleep_question_json`), queue one prompt. The next attempt sleeps whatever it
      finds. A person's message or a finished sleep closes the question.
- [x] 7. Delivery source `sleep_question`, which never wakes a chat, is dropped once a person wrote, and whose turn can
      neither fail nor park the task (`housekeeping`).
- [x] 8. Setting `sessionSnapshots.askAgentMinutes` (default 5, 0 = never ask).
- [x] 9. An Instant fallback keeps its recovery point, and the wake uses the restored repository.
- [x] 10. Docs: sleep guidance for agents, public docs, settings.

Not asked: a sleep a person requested, a node past its lifetime, a provider-limit wait, a finished
task, a preserved failed startup. Nobody waits longer in those cases.

## Bounds (rule 81)

- Bundle builds: at most 4 per pass and 8 per capture (a second pass only when the repository is
  saved without the conversation). Git's own packed sizes decide what to drop, so one rebuild
  is the normal case. Each build is bounded by the capture deadline.
- Question: at most one per idle period, and one per file over the life of the chat's record. It
  costs one more save (at most 256 MiB uploaded) and one agent turn. If the agent does not start
  answering, the sleep happens at the first sweep after the limit: 5 + at most 5 minutes later. If
  it answers, the normal idle interval (15 minutes) runs once more after its turn.
- Prompt: at most 20 file names, each at most 200 characters.

## Accepted consequences

- Evictions and other automatic saves can now be complete with important files left out, without
  asking. The woken agent is told what is missing, as for every left-out file.
- The Sleep button no longer refuses when a new repository file is too large: the chat sleeps
  without that file. Before, it failed three times and then lost everything outside Git as well.

## Acceptance criteria

- [x] A repository with a new file that does not fit goes to sleep and wakes with everything else.
- [x] The agent is asked once, and what it does about it is honoured.
- [x] An agent that does not answer does not prevent the sleep.
- [x] A question never wakes a sleeping chat.
- [x] A conversation that is too big does not cost the repository work, on VM and on Instant.
- [x] Real sleeps and wakes on staging show all of the above (evidence and video: PR #3288, which
      does not merge without them).
