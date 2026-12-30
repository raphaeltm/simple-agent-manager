---
title: Instant Sessions
description: How SAM's container-backed Instant sessions work, and how persistent sleep, wake, and recovery behave on both Instant and VM runtimes.
---

SAM can run an agent in one of two places:

| Runtime                            | What it is                                                               | Typical start time |
| ---------------------------------- | ------------------------------------------------------------------------ | ------------------ |
| **Instant** (Cloudflare Container) | A container that runs on Cloudflare's network. No cloud account needed.  | Seconds            |
| **VM workspace**                   | A full cloud VM on your own provider account, with your `.devcontainer`. | A minute or two    |

This page covers the **Instant** runtime and the persistent-session lifecycle shared by Instant and VM-backed conversations: snapshots, sleep, wake, and recovery.

For the VM path, see [Creating Workspaces](/docs/guides/creating-workspaces/).

## Am I on an Instant session?

You're on Instant when the **agent profile** (or skill) you picked has its runtime set to **Instant container**. That's the rule for work you start in SAM or with the CLI — it is an opt-in setting, not something SAM infers from your account. Work an AI app starts through the [SAM Connector](/docs/guides/sam-connector/) with an **Auto** profile, or none, is the exception: it runs on Instant when neither you nor the project has a cloud credential connected and no machine of yours is in the pool.

Set it under a project's **Profiles** page: create or edit a profile and choose **Instant container** as the runtime. Any chat you start with that profile selected runs Instant. Everything else you start in SAM or with the CLI runs as a task on a cloud VM. (One exception: if the deployment has containers switched off entirely, an Instant profile can't override that — see [For self-hosters](#for-self-hosters).)

Choosing Instant on a profile also fixes some of its other settings, because they don't apply: the workspace profile becomes lightweight, VM size and devcontainer options are disabled, and the task mode becomes `conversation` — which controls the conversation workflow, not automatic publication. In either mode, ask the agent to commit, push or open a pull request when you want to publish. See [What happens to your work](#what-happens-to-your-work).

Task submission preserves the runtime selected by your profile:

- **Attachments and saved ideas can use Instant.** With an Instant profile selected, these submissions skip VM compute pools. Attached files are delivered to the workspace before the agent starts. Clear explicit VM resource, size, location, provider, or devcontainer overrides before submitting; incompatible overrides return an error instead of changing your runtime.
- **`dispatch_task` uses Instant only when asked**, via the call's `runtime` argument or the profile it dispatches with.

The practical trade: an Instant session needs **no cloud provider credential**, which makes it the way to work on a fresh account or a self-hosted deployment where users haven't connected a cloud account. A VM task fails with `Cloud provider credentials required` if there's no credential available — yours, the project's, or the platform's.

## What you give up, and what you gain

|                                                     | Instant                                            | VM workspace                                             |
| --------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------- |
| Your own cloud credential needed                    | No                                                 | Only when no project or platform credential is available |
| Start time                                          | Seconds                                            | Minutes                                                  |
| Repository clone                                    | Yes — partial clone by default                     | Yes — partial clone from GitHub.com and GitLab.com       |
| SAM MCP tools                                       | Yes                                                | Yes                                                      |
| Your `.devcontainer`                                | Not built — always a lightweight environment       | Built with the `full` profile                            |
| Toolchain                                           | `git`, `gh`, `curl`, `jq`, `uv`, Node + agent CLIs | Whatever your devcontainer installs                      |
| Docker inside the workspace                         | No                                                 | Yes                                                      |
| Automatic port detection/exposure                   | No                                                 | Yes                                                      |
| Survives runtime teardown                           | Yes — via snapshot restore, see below              | Yes — via snapshot and replacement VM restore            |
| [Resource history](/docs/guides/session-resources/) | No — the **Resources** panel stays empty           | Yes — CPU, memory, I/O and OOM events are retained       |

Instant is the right choice for conversation, planning, code reading, and focused edits. Reach for a VM when the agent needs to build or test locally, start services, or use Docker. Instant can [publish a Compose application](/docs/guides/app-deployments/) through a separate Cloudflare builder.

`git` in an Instant session is signed in to GitHub for your repository, and SAM renews that
sign-in as it expires, so an agent can still push after the session has been running for hours.
The shell has no token for `gh`: agents run it through `exec_with_secrets`, which gets a current
one for each command. See
[Give a command GitHub access](/docs/guides/secret-execution/#give-a-command-github-access).

### "command not found" — you're probably on Instant

An Instant container is a slim Node image plus the agent CLIs. It does **not** carry your project's toolchain, and it doesn't build your `.devcontainer` to get one. So an agent asked to run your build or test suite can fail with `command not found` for anything that isn't in the row above — no system `python3`, no compilers or `build-essential`, no Go, Rust, Java, or Ruby, and no `docker`. (A Python 3.12 runtime and `uv` are present for SAM's own agent tooling, but Python is not on `PATH` and nothing is preinstalled for your project.)

SAM does not silently fall back to a VM when this happens — the agent just hits the error. The fix is to run the work on a VM instead: pick an [agent profile](/docs/guides/agents/#agent-profiles) whose runtime is **Cloud VM**, which submits the work as a task on a VM workspace with your `.devcontainer` built. That needs cloud compute — your own credential, the project's, or the platform's. See [Bring Your Own Cloud](/docs/guides/creating-workspaces/#where-your-workspaces-run-bring-your-own-cloud).

Keep an Instant profile around for quick conversational work and switch profiles when you need a real environment.

Note that the **Full** workspace profile does not override this: workspace profile and runtime are separate choices, and choosing Full on an Instant profile still gets you a lightweight container.

## What happens to your work

**SAM doesn't commit, push, or open a pull request for you**, on Instant or anywhere else. A Task's
agent is told to push its branch before it finishes; otherwise, ask the agent when you want the work
pushed or a pull request opened (see
[Where the work lands](/docs/guides/idea-execution/#where-the-work-lands)). What differs is whether
the work gets a branch of its own:

| How you started it                                                                                                                                       | Branch                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| A message-box chat on an **Instant** profile, with no attachments or resource overrides, not started from an idea                                        | None: the workspace stays on your default branch |
| Anything else: an Instant chat with attachments or resource overrides or started from an idea, a submitted task, or `dispatch_task`, in either task mode | Its own `sam/…` output branch                    |

A chat with no branch keeps whatever the agent changed in its container, until the agent pushes it
somewhere.

Instant clones the requested base branch before checking out a task's output branch. A new output branch starts at that base; an existing output branch keeps its remote commits.

Persistent-session snapshots retain the exact saved Git checkout, including uncommitted work and clean local-only commits, for the sleep window (seven days by default). Very large new files can be left out ([What gets restored](#what-gets-restored)). If you need a durable record beyond that window, **ask the agent to commit and push it to a branch**. Don't assume a PR is coming.

See [Where the work lands](/docs/guides/idea-execution/#where-the-work-lands) for the task-mode behavior.

## Sleep and wake

After an agent turn becomes idle, you can put a conversation-mode chat session with an attached workspace to sleep from the chat lifecycle control. Sleep writes a checkpoint, releases compute, and keeps the chat resumable. It is the reversible step before Archive: an awake idle conversation session shows **Sleep**, and an already sleeping session shows **Archive**. Task-mode sessions keep their task completion lifecycle; completed tasks sleep automatically. A requested sleep never waits on a stuck agent: if a turn is still running, SAM stops it first, then saves the checkpoint.

SAM can also sleep sessions automatically. VM sessions write and verify a final checkpoint after 15 minutes of inactivity by default; Instant uses its separately configured one-hour `CF_CONTAINER_SLEEP_AFTER` window. Completed tasks queue sleep immediately and release compute on the first scheduled sweep after their final prompt reaches idle, or once their final prompt has done no real work (no new messages or harness progress) for the idle interval. The idle clock only counts genuine ProjectData work activity—not runtime heartbeats—so an active turn is not intentionally cut off. Work the agent left running in the background (a long build or test run it is waiting on) keeps the session awake for up to two hours, by default, after its last real work or progress; new progress extends it, and heartbeats alone don't. A conversation that reaches SAM's 24-hour limit on running compute is put to sleep, so your next message wakes it, instead of being shut down.

Sending a message in the same chat wakes it. The composer stays visible while the session is sleeping so the chat remains the wake affordance. Waking is not instant: SAM has to start runtime compute, restore the saved home directory, exact Git checkout, repository work in progress, and harness session, and only then deliver the queued message. Instant starts a fresh container; a VM session provisions a replacement workspace because the original workspace may already have been deleted.

Sleeping Instant sessions retain their container identity throughout the snapshot retention window; neither the ordinary node lifetime limits nor automatic workspace cleanup remove their wake target. The snapshot purge destroys the container when retention ends. Archive or deleting the workspace permanently destroys a sleeping container without waking it first.

An ordinary sleep requires a complete, verified final snapshot. If snapshots keep failing, SAM
retries within the configured budget: three failed attempts or 15 minutes by default. After that,
SAM terminates the idle runtime to avoid ongoing compute charges, even without verified exact
Git or filesystem recovery. It keeps the conversation and successful backups and warns that
unpublished files and saved agent state may be lost. When a verified Git recovery point exists,
continuation restores it with a fresh agent, on both VM and Instant. Otherwise,
continuation starts fresh from the transcript. Active work remains protected, and failed runtime
cleanup keeps retrying until confirmed. See [SAM could not save a complete snapshot](/docs/guides/session-troubleshooting/#sam-could-not-save-a-complete-snapshot).

If a sleeping session cannot wake, SAM says so rather than leaving your message queued out of sight: the chat gets a system message starting **Wake failed:** with the reason, and the session list marks the chat **Wake failed** in red. [Session Troubleshooting](/docs/guides/session-troubleshooting/#wake-failed) explains each reason and what to do about it. If SAM can start compute but cannot restore the saved files, the agent starts fresh from the persisted transcript, and the chat says what could not be restored. If files are missing, SAM keeps that save for 7 days, and the agent can [get the files back](/docs/guides/session-troubleshooting/#get-the-files-back). A chat that slept through the fallback always starts a fresh agent from the transcript, because its saved agent session is older than its conversation.

During an Instant wake you may see:

> **Waking and restoring the Instant session. Wait for restore to finish, then send your message.**

Wait for it to clear rather than resending. The saved message is scheduled for delivery as soon as its current runtime finishes waking, on both Instant and VM sessions. Duplicate or obsolete wake completions cannot replay a message.

Interactive Instant requests use `CF_CONTAINER_WAKE_TIMEOUT_MS` (two minutes by default). Durable queued messages use short preparation attempts (`PROMPT_DELIVERY_BACKGROUND_TIMEOUT_MS`, five seconds by default); a preparation timeout leaves the wake running and the message queued, until readiness schedules another attempt. Their overall limit is the delivery TTL (`PROMPT_DELIVERY_TTL_MS`, one hour by default).

## What gets restored

Runtime compute is not the durable session. Cloudflare can reclaim an Instant container, and SAM intentionally stops and later deletes sleeping VM workspaces. SAM keeps a **session snapshot** in R2 so either runtime can continue where it left off.

In short, when a chat sleeps and wakes with the default settings:

| Kept                                                         | Not kept                                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------------- |
| The conversation, and the agent's own memory of it           | Running programs, such as a dev server                              |
| The repository, with commits and changes that are not pushed | Files Git ignores, such as `.env`, `node_modules` and build output  |
| Files you attached to the chat, and the folder `~/keep`      | Caches and tools the agent installed                                |
| The rest of the home folder, as far as it fits               | Sign-in files such as `.ssh` and `.npmrc`, and everything in `/tmp` |

**To make sure of a file, ask the agent to push it or to upload it to the [Library](/docs/guides/library/).**
A save can take 1 GiB (256 MiB up to `v2026.12.28`) and is kept for 7 days. After that the chat expires: you can still read it, but its files
are gone. `~/keep` and attached files are saved before the rest of the home folder, but only if they fit. A
repository in the middle of a merge or rebase is not saved.

A chat on [your own machine](/docs/guides/own-machines/#when-a-chat-sleeps) also keeps its repository and home
folder there, with what a save leaves out, for 7 days by default or until the disk is nearly full.
If that machine is off or full, the chat can go on from its save on another one. What the save left out is then gone
as soon as the chat falls asleep there.

The rest of this section has the details. A snapshot captures:

- **The agent's own session state** (its transcript and settings). This is what lets Claude Code or Codex resume the conversation rather than forget it.
- **The exact Git checkout** — the saved `HEAD` commit, branch or detached state, canonical upstream metadata, working tree, and index. Clean local-only commits are bundled too. Restore verifies the final `HEAD`; if it cannot recreate the saved commit and ref state, wake reports degraded recovery instead of silently continuing on a different commit.
- **The folder `~/keep`.** Agents are told to put work files they will need later there, because it comes right after the session state and the repository, before anything else. The agent creates it when it needs it.
- **Files attached to the chat.**
- **The rest of your home directory, as far as it fits.** SAM saves it folder by folder, smallest first, and leaves out a whole folder when it does not fit. A large download, such as a second programming-language toolchain, is left out instead of stopping the sleep.

- **New repository files too large for the save are the exception to the repository rule.** If uncommitted new files make the repository bigger than the save, SAM leaves out the largest ones and saves everything else: commits, changes to tracked files, and the other new files. Files Git already has under any name are never left out, and new files under 1/256 of the save (4 MiB by default) are not given up to make room for the conversation (`packages/vm-agent/internal/server/session_snapshot_wip_fit.go`).

**SAM asks the agent first.** When a new repository file, a file in `~/keep` or an attached file does not fit, SAM sends the agent one message that names the files, before an automatic sleep (`askAgentBeforeSleep` in `apps/api/src/services/session-sleep-question.ts`). The agent can upload a file to the Library, push it, or make room. If it does not respond within 5 minutes (admin setting `sessionSnapshots.askAgentMinutes`; 0 turns this off), the chat sleeps without those files at the next sleep check, up to 5 minutes later. If the agent takes a turn, the normal idle time starts again and the chat then sleeps with whatever fits. SAM does not ask when you select **Sleep**, when a task is finished, when a machine reaches its time limit, or when the agent is waiting for a provider limit.

When something was left out, the session still sleeps and wakes normally. The agent is told which files and folders are missing with its first message after the wake (`snapshotLeftOutNote` in `packages/vm-agent/internal/server/session_snapshot_left_out.go`), and the snapshot manifest lists them under `leftOut`. Agents also learn what sleep keeps when a session starts (`buildSleepInstruction` in `apps/api/src/routes/mcp/sleep-instructions.ts`).

A snapshot deliberately **excludes**:

- **Credential files** — `.ssh`, `.aws`, `.netrc`, `.npmrc`, `.git-credentials`, `.config/git/credentials`, `.config/gh`, `.claude/.credentials.json`, and `.codex/auth.json` are never uploaded. Snapshots live in object storage, so plaintext secrets must never enter them. SAM puts back the credentials it manages when it restores. A credential you saved in one of these files yourself is gone after a sleep, so store it as a [Secret variable](/docs/guides/secret-execution/) instead (`homeExcludePrefixes` and `homeExcludeFiles` in `packages/vm-agent/internal/server/session_snapshot_archive.go`).
- **Re-fetchable caches and tool installs** — `.cache`, `.npm`, `.npm-global`, `.cargo`, `.rustup`, `.local/bin`, `.local/lib`, `.local/share/uv`, `.docker`, `node_modules` (including OpenCode's generated dependency tree), Codex's download cache (`.codex/cache`, or `cache` under an external `CODEX_HOME`), editor servers, and temporary agent debug data. Agent CLIs that lived under `.npm-global` are installed again when a woken session finds them missing. `.npm-global`, `.local/share/uv`, the Codex cache and `.config/git/credentials` are skipped only when a new snapshot is taken (`homeCaptureExcludePrefixes`), so snapshots taken before that change still restore. Harness state under `.local/share`, `.claude`, and `.codex` remains eligible; generated agent configuration and credential files are recreated from the control plane on restore.
- **Symbolic links, sockets, FIFOs and devices in your home directory.** Restore never recreates them. A socket, FIFO, device, or a link that points inside your home directory or into a runtime or system directory such as `/tmp`, `/run` or `/usr`, is listed under `omitted` in the snapshot manifest and does not make the snapshot incomplete. A link to data outside your home directory is listed under `leftOut`, because that data is not saved; inside the agent's own session state it makes the snapshot incomplete (`nonRegularSnapshotEntry` in `packages/vm-agent/internal/server/session_snapshot_diagnostics.go`). A linked folder that the agent keeps its session state in or behind, for example `~/.codex` or `~/.local`, also makes the snapshot incomplete wherever the link points, because the agent would not find its conversation after the wake (`leadsToHarnessState` in `session_snapshot_home_plan.go`).
- **Ordinary files git ignores.** Work-in-progress capture is driven by git, so a local `.env`, virtualenv, or build output is not captured. The exception is an agent harness data root such as `CODEX_HOME` when it sits outside your home directory: SAM captures its non-credential session state in a reserved snapshot namespace so the conversation can resume.
- **Everything else outside the repository and your home directory**, such as `/tmp` or a second checkout beside the repository, and running processes.

:::caution
Four limits are worth planning around. None of them is shown in the UI ahead of time:

- **Snapshots expire after 7 days of sleep** by default (admin setting `sessionSnapshots.keepDays`, 1 to 365 days; a chat keeps the date it got when it went to sleep). **The conversation ends as Expired.** Its transcript stays readable; type what's next in the **Fork** box where the message box was to continue in a new chat ([Fork an archived or expired chat](/docs/guides/chat-features/#fork-an-archived-or-expired-chat)). SAM does not silently wake it without its saved workspace.
- **Size is capped** at 1 GiB for everything together by default (admin setting `sessionSnapshots.saveMaxMb`, 256 to 2,048 MB; `resolveSessionSnapshotLimits` in `apps/api/src/services/session-snapshot-limits.ts`). A self-hosted box without its own store key stops at 1,024. A change applies from the next save (a save that is being made keeps the limit it started with), and a save made under a larger limit still wakes. Files outside the repository are compressed first, so the limit applies to their compressed size; at most 2 GiB of them, before compression, goes into one save (admin setting `sessionSnapshots.uncompressedMaxMb`). The agent's session state is saved first. For Claude Code and Codex, the current conversation comes before the agent's other files (`planRequiredSnapshotGroups` in `packages/vm-agent/internal/server/session_snapshot_home_plan.go`), then the repository, then `~/keep`, attached files and the rest of the home directory in the room that is left (`optionalParts` in `packages/vm-agent/internal/server/session_snapshot_home_archiver.go`). Large new repository files are left out first when the repository does not fit. For Claude Code and Codex, older conversations of 8 MiB or more are left out like other home files. If the current conversation still does not fit beside the repository, the repository is saved, the snapshot is incomplete, and a wake after the fallback starts a fresh agent in that repository. Snapshot artifacts use short-lived direct R2 uploads when configured (with exact checksum binding on current agents); busy legacy VM agents use a same-user current-agent relay, so this budget is not reduced by the Worker's request-body limit. The repository bundle holds commits not durably recoverable from default or archive history, plus the worktree and index state. Commits reachable only from a feature upstream remain bundled so deleting that branch during sleep does not lose them. Capture checks the current remote default and retained history archive tags (`refs/tags/archive/*`) rather than relying on cached `origin/HEAD`, so absent or stale default refs do not cause published history to enter the bundle. When necessary, capture refreshes default or annotated archive commit ancestry using a verified commit-only fetch; trees and blobs are not downloaded. Published prerequisites are fetched from origin on wake (`snapshotWIPBundleBasis` in `packages/vm-agent/internal/server/session_snapshot_bundle.go`). When the Git host refuses or does not answer during capture, the bundle is made from what is on disk. If old file contents are missing for that, it also leaves out commits that were already pushed to any branch, and the wake gets those from origin (`writeSnapshotBundle`). The `archive/*` namespace is reserved for retained commit history: archive tags must point to commits and remain available until dependent snapshots expire. Repositories that put file blobs in this namespace do not meet that contract; Git can transfer such explicitly requested objects despite filtering. Unknown lightweight archive tips are not downloaded during capture. Feature branches and ordinary tags are not used as prerequisites because they can be deleted while a session sleeps. A repository bundle that still does not fit after new files are left out is recorded as skipped. When many files are skipped, the record keeps diagnostics and the largest files, and summarizes the rest so the completion request stays under `SESSION_SNAPSHOT_JSON_BODY_MAX_BYTES`.
- **Final checkpoint waiting is progress-based** (`SESSION_SNAPSHOT_PROGRESS_IDLE_TIMEOUT_MS`). Large snapshots may run longer than the request-acceptance budget as long as the vm-agent keeps reporting durable progress. A capture that stops reporting progress is recorded as degraded, so that sleep attempt fails and counts toward the bounded retries described in [Sleep and wake](#sleep-and-wake).
- **A repository mid-merge is skipped entirely.** If a merge, rebase, cherry-pick, or revert is in progress when the runtime goes away, none of the repository work in progress is captured.

Push anything you care about. A snapshot is a convenience for resuming a conversation, not a backup.
:::

## When something goes wrong

If a chat shows a banner, a **Wake failed** message, a failed task, or a notice that SAM lost
contact with its machine, [Session Troubleshooting](/docs/guides/session-troubleshooting/) says
what each one means for your work and what to do next.

## Starting a chat is durable

Launching an Instant session takes several steps. SAM does the bookkeeping up front — the node, workspace, and chat session records, and your first message — then **accepts** the request and finishes the slow parts in the background: starting the container, cloning the repository, starting the agent, and delivering your prompt, so closing the tab or losing your connection partway through no longer strands the chat in a queued state. Come back to the session list and the session will either be running or have a visible failure — not stuck.

If the agent rejects its first start in a new Instant workspace—for example, because its
credential has expired—SAM fails the task and schedules the workspace for snapshot and sleep.
This preserves files that changed while the agent was starting, such as files you uploaded.
SAM blocks further workspace changes before the final capture.
After verifying the saved workspace, SAM releases the container. When you fix the credential
and wake the saved chat, SAM restores its files and starts a fresh agent. If SAM cannot safely
stop writers or complete capture within the sleep-episode budget, it retains the workspace
and alerts the operator. This startup path never discards unsaved files through the
transcript-only fallback. While SAM preserves them, you cannot open the workspace's files.
After the capture problem is resolved, use **Sleep** to retry preservation; this explicit action
starts a fresh retry budget. Follow-ups use the normal delivery queue while startup
preservation finishes, then wake the saved chat. Fix an expired credential before sending
the follow-up. See
[Session Troubleshooting](/docs/guides/session-troubleshooting/#when-a-task-fails).

Initial Instant uploads keep their staged source until the installation’s temporary-upload
retention expires (one day by default, configurable with `tempUploadTtlDays`). This also keeps
the upload source available while startup preservation runs. **Retry** does not automatically
restore these uploads; attach them again when starting a new task. The copy you can
[open again from the chat](/docs/guides/chat-features/#attach-files-to-a-message) is kept
separately and does not expire with the staged upload.

If container sleep cannot be confirmed after the checkpoint, the workspace can show
**Stopping** while durable cleanup retries: one minute initially, then
exponential backoff capped at one hour. After 24 hours, the next due retry quarantines the
attempt for operator attention (within 25 hours, plus scheduling delay). Quarantine bounds
retries; it does not confirm that an unavailable container service released compute.
If SAM cannot hand the stop to durable cleanup, it uses the existing sleep-episode budget
(three failed attempts or 15 minutes by default), then retains the checkpoint for operator
attention. The five-minute sweep normally records elapsed exhaustion on the next selected
pass; queue backlog and scheduler or storage delays add to that time. Quarantine stops automatic
retries and can retain billed compute until the operator resolves the failure.

## Limits worth knowing

| Behavior                                   | Default                   | Setting                                                                                |
| ------------------------------------------ | ------------------------- | -------------------------------------------------------------------------------------- |
| Idle before sleeping                       | 1 hour                    | `CF_CONTAINER_SLEEP_AFTER`                                                             |
| VM idle before sleeping                    | 15 minutes                | `SESSION_SLEEP_AFTER_MS`                                                               |
| Completed task sleep intent                | Immediate                 | task-completion lifecycle                                                              |
| How long active work can hold sleep off    | 2 hours                   | `CF_CONTAINER_ACTIVE_WORK_MAX_MS`                                                      |
| Interactive wake + restore budget          | 2 minutes                 | `CF_CONTAINER_WAKE_TIMEOUT_MS`                                                         |
| Attempts to restore a snapshot             | 2 (minimum)               | `CF_CONTAINER_RECOVERY_MAX_ATTEMPTS`                                                   |
| Replacement-VM wake attempts in a row      | 3, then a 15-minute pause | `SESSION_SNAPSHOT_RECOVERY_MAX_ATTEMPTS`, `SESSION_SNAPSHOT_RECOVERY_ATTEMPT_DECAY_MS` |
| Start budget (includes repo clone)         | 2 minutes                 | `CF_CONTAINER_CREATE_WORKSPACE_TIMEOUT_MS`                                             |
| Repository clone filter                    | `blob:none`               | `CF_CONTAINER_CLONE_FILTER`                                                            |
| Snapshot retention                         | 7 days                    | Admin setting `sessionSnapshots.keepDays`                                              |
| Save kept after a failed restore           | 7 days                    | Admin setting `chat.keptSaveDays`                                                      |
| Snapshot size cap (combined)               | 1 GiB                     | Admin setting `sessionSnapshots.saveMaxMb`                                             |
| Home files in one save, before compression | 2 GiB                     | Admin setting `sessionSnapshots.uncompressedMaxMb`                                     |
| Wait for the agent before sleeping         | 5 minutes                 | Admin setting `sessionSnapshots.askAgentMinutes`                                       |
| Largest single uncommitted repository file | The snapshot size cap     | `SESSION_SNAPSHOT_ENTRY_THRESHOLD_BYTES`                                               |
| Final snapshot no-progress watchdog        | 2 minutes                 | `SESSION_SNAPSHOT_PROGRESS_IDLE_TIMEOUT_MS`                                            |

Instant sessions clone with `--filter=blob:none` by default so start time tracks the size of your working tree rather than the size of your repository's entire history. Self-hosters can set `CF_CONTAINER_CLONE_FILTER=off` to force full clones.

Concurrency is also capped per deployment by the container binding's `max_instances` in `apps/api/wrangler.toml` — worth raising before rolling Instant out to a team. In exchange, Instant sessions consume **no cloud VM quota** and need no cloud credential, which is the main reason to adopt them.

See the [Configuration Reference](/docs/reference/configuration/) for the full list.

## For self-hosters

Instant sessions require **Cloudflare Containers**, which requires a Workers Paid plan.

The runtime is enabled only when `CF_CONTAINER_ENABLED` is exactly `true` (or the legacy `SANDBOX_ENABLED`) — it is **off when neither is set**. The deploy workflow injects `true` for you, so a deployment made through it has Instant sessions on by default; a Worker started some other way (a local `wrangler dev`, a hand-rolled config) does not, and explicit Instant task submissions return an unavailable-runtime error.

Set it to `false` in your GitHub Environment before deploying if your account cannot use Containers. With Containers off, use a VM profile; an explicitly selected Instant profile is rejected. SAM uses a project-scoped compute credential first, then a personal compute credential, then an administrator-configured platform compute credential as the installation fallback.

See the [Self-Hosting Guide](/docs/guides/self-hosting/).
