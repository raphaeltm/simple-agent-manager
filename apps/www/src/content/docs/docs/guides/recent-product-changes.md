---
title: Recent Product Changes
description: User-facing SAM changes from the latest development cycles, with practical notes on where to use them.
---

This page summarizes recent changes that affect how people use SAM. Use it as a quick orientation when returning to the product after a week away, then follow the linked guides for the full workflow.

## Next release (after v2026.12.28)

Finished, but not in a release when this was written.

### For everyone

- **Choose macOS or Linux for a chat.** **Required OS** in **Chat options** sends one chat to a Mac or
  to Linux. You can also set it on a skill, profile, trigger or project, so that an iPhone build always
  gets a Mac. If no suitable machine is available, SAM says so instead of starting on the wrong one.
  → [Which chats a Mac should get](/docs/guides/own-machines/#which-chats-a-mac-should-get)
- **See what a chat sends and receives.** **Resources** in a chat now charts network traffic. Its new
  **Project network** tab lists the hosts your agents contacted, and **New · 24h** shows the ones that
  appeared in the last day.
  → [Network activity](/docs/guides/session-resources/#network-activity)
- **On your own Mac: Docker, and faster Xcode builds.** You can turn Docker on from the Mac's page. A new
  chat's first Xcode build starts from what earlier chats on the project compiled. The machine's page also
  says which macOS and Xcode updates Apple offers and how to install them.
  → [Docker on a Mac](/docs/guides/own-machines/#docker-on-a-mac),
  [Faster Xcode builds](/docs/guides/own-machines/#faster-xcode-builds),
  [Update your tools](/docs/guides/own-machines/#update-your-tools)
- **A sleeping chat can save 1 GiB** (was 256 MiB). Claude Code's and Codex's current conversation is
  saved before the agent's other files, so a chat with a lot of agent state is less likely to lose it. If
  the conversation does not fit beside the repository, you still have all messages in the chat, but a fresh
  agent takes over after the wake.
  → [What gets restored](/docs/guides/instant-sessions/#what-gets-restored)
- **Later chats on a rented machine start sooner.** SAM installs the coding agent once per machine and
  copies it into the workspaces that follow, instead of downloading it each time.

### For self-hosters & admins

**Updating from a version before v2026.12.28?** First check the Cloudflare token permission
[in this cycle's section](#for-self-hosters--admins-1).

There are no new secrets, and no setting you have to change. The update runs its database migrations by itself. The
VM agent changed, so running VMs are replaced as they become idle.

- **SAM tool calls in a quick burst no longer fail.** Until now an installation counted SAM tool calls
  in KV unless someone ran the **Reliability Storage Activation** workflow by hand, and an agent making
  more than about ten calls in a few seconds got errors. The update now switches the request counter
  and workspace boot logs to Durable Object storage by itself, about two minutes after its database
  migration runs. An installation that already ran the workflow is left exactly as it is, and the
  workflow is no longer needed. The request window is now fixed at 60 seconds: if you set
  `MCP_RATE_LIMIT_WINDOW_SECONDS` to anything else, the update stops before its migrations and
  tells you to remove it (on a sealed self-host box, with `--unset`).

- **Admins set how much a sleeping chat saves, and for how long.** Two new settings in
  **Admin → Settings**, `sessionSnapshots.saveMaxMb` (256 to 2,048) and `sessionSnapshots.keepDays`
  (1 to 365, default 7), replace the variables `SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES` and
  `SESSION_SNAPSHOT_TTL_DAYS` once saved. With the new default, stored saves can take up to four times
  the space they did.
  → [Sleep snapshots](/docs/guides/admin-settings/#sleep-snapshots)
- **Network reports are kept for up to 7 days.** `operations.networkAuditRetentionDays` shortens that.
  Everyone with access to a project can see its report.
  → [Network activity](/docs/guides/session-resources/#network-activity)

## This cycle: 22 – 29 December 2026

The release each change arrived in is named in brackets.

**Check these:**

- Do you run the installation? **Before** you update, check
  [one token permission](#for-self-hosters--admins-1).
- Did you add a Mac on v2026.12.27? Once your installation runs `v2026.12.28` or later, leave the Mac
  online for ten minutes so that it can update itself. Then restart it once.
- Does a profile use GPT-5.6 Sol, GPT-5.6 Terra or SubQ Savant 1.4 Free? See [Model changes](#model-changes).
- Did you use the terminal in a workspace? It is gone: ask the agent to run commands in the chat.

### For everyone

**Run chats on your own computer**

- **Add a Linux computer or a Mac you already have** (v2026.12.27). One command connects it, and your
  chats run there without a cloud account or opened ports. On a Mac, agents can build iPhone and iPad
  apps and test them in the simulator.
  → [Your Own Machines](/docs/guides/own-machines/)
- **More on your own machines** (v2026.12.28). Each chat's memory and processor use is shown, Mac builds
  run at full speed, and Antigravity, Mistral Vibe and Amp now also install on a Mac (we have not tried a whole
  chat with them there yet). SAM can update
  Docker on Ubuntu and Debian, and you can lock those updates with a passkey that the machine itself checks.
  → [What runs on it](/docs/guides/own-machines/#what-runs-on-it),
  [Update your tools](/docs/guides/own-machines/#update-your-tools)

**Protect your account**

- **Two-factor authentication** (v2026.12.22). Add an authenticator app or a passkey under
  **Settings → Security**. It is optional, and SAM gives you ten recovery codes.
  → [Two-factor authentication](/docs/guides/two-factor-authentication/)

**The Inbox is a conversation**

- **Files are shown where the agent mentions them** (v2026.12.25). Pictures, videos and PDF covers appear
  in the ask and in the agent's responses. A paperclip lists every file in the item, and **‹** and **›**
  in the preview go through them all (v2026.12.26).
  → [Look through an item's files](/docs/guides/inbox/#look-through-an-items-files)
- **You see what is new.** An item opens at the first thing the agent did after your last reply, under
  **New since your reply**, and a note marks each edit the agent made (v2026.12.25). The open item stays
  up to date, and shows its project, its chat and when it was filed (v2026.12.24).
  → [Answer an item](/docs/guides/inbox/#answer-an-item)
- **The archive is newest first** (v2026.12.24). **Archived** is now a chip at the end of the filter row
  (an icon on phones) and lists what you archived, answered or replied to most recently at the top.
  You can also archive a permission that you declined by replying (v2026.12.25).
  → [The list](/docs/guides/inbox/#the-list)

**Chats keep more, and start more reliably**

- **Sleep keeps what matters** (v2026.12.26). Files you attached and the folder `~/keep` are saved. When
  something important does not fit, SAM asks the agent what to do before an automatic sleep, and a large
  file no longer stops the chat from sleeping.
  → [What gets restored](/docs/guides/instant-sessions/#what-gets-restored)
- **Files that a wake could not restore are not lost** (v2026.12.26). SAM keeps that save for 7 days.
  Ask the agent to get the files back.
  → [Get the files back](/docs/guides/session-troubleshooting/#get-the-files-back)
- **Scheduled, webhook and workflow chats update live** (v2026.12.27). They used to show
  **Reconnecting** for about three minutes when you opened them.
- **The app opens on a slow or missing connection** (v2026.12.27). It starts from what your device
  saved, and a chat you opened before shows its saved messages while SAM connects.
- **An agent's reply no longer starts typing again from the beginning** when more of it arrives, and a
  message you send twice shows twice (v2026.12.27).
- **Lightweight workspaces no longer wait for another workspace's build** on the same machine
  (v2026.12.27).
- **A chat waits for a machine that is updating itself** (v2026.12.27) instead of failing.
- **A Hetzner token that Hetzner refuses fails at once** (v2026.12.27) instead of being retried, and you
  can delete the node that was never created. With any provider, if you replace a saved token with one the provider
  refuses, SAM keeps the old one.

**What you can ask an agent to do**

- **Run commands you approved once** (v2026.12.24). The agent proposes a set of commands and you review
  them. It can then run them again in this chat without asking. A command can use a key you enter: SAM
  keeps it out of the chat, but other code in the agent's container could read it while the command runs.
  An admin has to turn this on.
  → [Approve commands for a chat](/docs/guides/secret-execution/#approve-commands-for-a-chat)
- **Save an experiment for another chat** (v2026.12.24). The agent pushes a branch to a private
  repository inside SAM, and another chat in the project can continue from it.
  → [Save an experiment in SAM](/docs/guides/project-files/#save-an-experiment-in-sam)
- **Tidy the Library** (v2026.12.23.1). Agents can move, rename, tag and delete Library files. A project
  now holds 10 GiB (v2026.12.24).
  → [Your agents and the Library](/docs/guides/library/#your-agents-and-the-library)
- **Save a setting for the whole project** (v2026.12.27), such as a public service name. It reaches
  every chat at its next agent start. Secrets are refused.
  → [Shared project settings](/docs/guides/agents/#shared-project-settings)
- **Use GitHub from one command at a time** (v2026.12.24). SAM gives `gh` a fresh token, read-only or
  read-write, for that command only. The agent's shell no longer has one. `git push` works as before.
  → [Give a command GitHub access](/docs/guides/secret-execution/#give-a-command-github-access)

**Removed**

- **Human terminals are gone** (v2026.12.24). Ask the agent to run commands in the chat. Workspace chat,
  files, Git and boot logs remain.

### Model changes

- **OpenCode** adds Claude Opus 5.6, Claude Sonnet 5.6, and SubQ Savant 1.4 and 1.5. **OpenCode Go** adds
  Kimi K3.2 Flash and SubQ Savant 1.4 and 1.5. Both drop SubQ Savant 1.4 Free: check any profile that
  names it (v2026.12.28).
- **GPT-5.6 Sol and Terra on Codex** are now marked as legacy, for an API key or an eligible workspace
  only. If a profile on a ChatGPT plan names one, choose a newer model (v2026.12.28).
  → [Choosing a model](/docs/guides/agents/#choosing-a-model)

### For self-hosters & admins

**Before updating to v2026.12.28 or later,** check the Cloudflare token permission below. There are no new secrets
to supply, and the update runs its database migrations by itself.

- **New VMs use Cloudflare Tunnel by default** (v2026.12.28) instead of a public IP address, unless
  `VM_AGENT_TRANSPORT` is set. The installation's Cloudflare API token needs **Account → Cloudflare One
  Connector: cloudflared → Edit**; tokens the installer created have it.
  - Without it, new VMs keep using a public IP, and **Admin → Errors** names the permission. Once an
    installation has created tunnels (for VMs or machines people add), losing the permission stops new VMs
    instead.
  - Running VMs keep what they have. To stay on public IPs in a GitHub Actions deployment, set
    `VM_AGENT_TRANSPORT=vm-public-dns`; it is deprecated and will be removed in a later release.

  → [VM transport and TLS](/docs/reference/configuration/#vm-transport-and-tls)

- **Put the installer in your account with one command** (v2026.12.24), and download about 75 MB instead of
  1.6 GB to do it (v2026.12.27).
  → [Put the installer in your account](/docs/guides/installer/#put-the-installer-in-your-account)
- **Choose an update channel** (v2026.12.23). Under **Settings → Update channel** in your installation
  service, pick **Edge** (the newest `main` commit whose checks passed), **Daily** (unchanged, and still
  the default) or **Versioned** (numbered versions such as `v1.2.0`). Every update still moves forward
  only and needs your approval. Your service gets the control with its next update.
  → [Choose an update channel](/docs/guides/installer/#choose-an-update-channel)
- **Decide whether people may add their own machines** (v2026.12.27). It is on, with five per person.
  → [People's own machines](/docs/guides/admin-settings/#peoples-own-machines)
- **Approved commands are off until you turn them on** with `approvedCommands.enabled` under
  **Admin → Settings → Operations** (v2026.12.24).
- **Built devcontainers are kept in your own R2 storage** (v2026.12.27), so a new machine reuses them
  instead of building from scratch. It needs the installation's R2 access keys. To turn it off, set
  `devcontainerCache.enabled` in **Admin → Settings**.
  → [Reusing a built devcontainer](/docs/guides/creating-workspaces/#reusing-a-built-devcontainer)
- **A deployment server that goes quiet is reported** (v2026.12.28) to its owner's Inbox. SAM never stops
  or redeploys it for that. **Restart VM agent** refuses a restart that would leave a server unable to
  report.
  → [Silent deployment servers](/docs/guides/admin-settings/#silent-deployment-servers)

## Previous cycle: 15 – 22 December 2026

### For everyone

Most of these arrived in v2026.12.16; the release is named where it's later.

- **The Library has no folder limit, and `_` works** (v2026.12.16.2). A project could hold at most
  500 Library folders; now it holds as many as its files need, within its file and storage limits. In a
  Library of 300 files or more, a search containing `_` found nothing; listing a folder whose name
  contains `_` together with its subfolders, as agents do, returned nothing; and folders inside
  such a folder did not show. All three work now. The Library also has its own guide.
  → [Project Library](/docs/guides/library/)
- **Sleep finishes after you close the tab.** Once you select **Sleep** on a chat, you can close the
  tab or lock your phone: SAM finishes saving the snapshot and putting the chat to sleep without
  the page open.
  → [Sleep didn't finish](/docs/guides/session-troubleshooting/#sleep-didnt-finish)
- **Agent messages are not lost when a machine moves on to your next chat.** When SAM reuses a
  warm workspace for a new chat, it first delivers what the previous chat's agent was still
  sending. Anything it cannot deliver stays on the machine for recovery instead of being dropped.
  → [Recover undelivered messages](/docs/reference/vm-agent/#recover-undelivered-messages-after-a-session-switch)
- **A task no longer fails when its machine finishes booting right at the timeout.** A machine
  that finished booting just
  as SAM's boot timeout ran out was declared failed, and then sat empty, counting against your
  machine limit and holding back later tasks until someone deleted it. SAM now uses the machine,
  or hands an empty one back to the warm pool.
- **Deleting a workspace that never got a machine finishes.** It no longer stays **stopping**.
- **Settings → Usage counts each SAM assistant request once.** Requests that went through
  Cloudflare AI Gateway were counted twice. Usage recorded before the fix can still include the
  duplicates.
  → [Usage totals](/docs/guides/sam-assistant/#usage-totals)
- **Files says when a repository is too big to browse.** For SAM-native repositories, when
  **Browse** or **Changes** reaches its safety limits, Files explains and suggests opening the
  repository in a workspace, instead of showing an empty repository or "no changes".
  → [When browsing reaches a limit](/docs/guides/project-files/#when-browsing-reaches-a-limit)
- **For agents: idea writes that are too long are refused, not cut.** An idea title over 200
  characters, or plan content over 65,536, returns an error and saves nothing from that call.
  The agent can shorten the plan, or post a progress note instead, which does not count against
  the plan's limit.
  → [For agents](/docs/guides/ideas/#for-agents)

### Model changes

The Claude changes below are in v2026.12.22.

- **Claude Opus 5.6 and Claude Sonnet 5.6.** Anthropic's newest Opus and Sonnet (1M-token context)
  are selectable for Claude Code in an agent profile and through the SAM AI proxy. Sessions that
  start after the update run Claude Code 2.1.354, which both models need. No profile's model
  changes by itself. Opus 5.6 needs an Anthropic organization with 30-day data retention.
  → [Choosing a model](/docs/guides/agents/#choosing-a-model)
- **Claude Code under SAM-managed AI** now defaults to Claude Sonnet 5.6 (was Sonnet 5) when a
  profile names no model. → [AI Provider Modes](/docs/guides/agents/#ai-provider-modes)
- **Live steering on Claude Code** now uses the stock Claude ACP adapter, which delivers your
  message between tool calls without cancelling queued work, the same behaviour SAM previously
  patched in.
  → [Sending a message while the agent works](/docs/guides/chat-features/#sending-a-message-while-the-agent-works)
- **SAM-managed AI prices for Claude Opus 5.5 and Sonnet 5 now match Anthropic's list prices**:
  $4 / $20 per million input / output tokens for Opus 5.5 (was $5 / $25), and $2 / $10 for Sonnet 5
  (was $3 / $15). Where SAM prices usage itself (an installation without Cloudflare AI Gateway,
  and the SAM assistant), Usage and spending caps count new requests at these prices; with AI
  Gateway, Cloudflare's own figures still decide.
- **OpenCode** adds Kimi K3.1 Pro Fast, Hy4, GLM-5.3 Fast, DeepSeek V4.1 Flash 1214 Fast, MiniMax
  M3.1 Flash, Gemini Helium, Nemotron 3.5 Super VL and Muse Ember 1.1 (several also on OpenCode
  Go), and renames the DeepSeek V4.1 Flash models to their 1214 versions. It drops Tidepool Alpha
  Free, and on OpenCode Go, Muse Ember 1.1 Free and Muse Spark 1.2 and 1.3 Contributor: check any
  profile that names one of these. From v2026.12.21.1.

### For self-hosters & admins

**Updating needs no action** beyond approving the update across the history restart
below: no new secrets, settings or database migrations.

**SAM's git history restarted on 19 December 2026.** `main` became one new first commit with the
same files; the old history is kept under the tag `archive/pre-fresh-root-2026-12`.

- **A fork made before the restart can no longer sync with SAM**, and the **Update Self-Hosted
  Instance** workflow that synced forks is gone (v2026.12.20). To keep updating, move the
  installation to the installer with a takeover.
  → [Forks can no longer sync with SAM](/docs/guides/self-hosting/#forks-can-no-longer-sync-with-sam)
- **An installation service updates across the restart** once you approve it: **Check for an
  update** shows **GitHub history was replaced** instead of refusing. Agents cannot start that
  update. This needs a service whose own code is new enough: its **Overview** tab shows v2026.12.16.2
  or later, it does not say **This service could not update itself**, and its `/health` page shows
  a `version`. A service that fails any of these refuses every update after the restart and cannot
  fix itself: open an issue on GitHub for help moving it.
  → [If SAM's GitHub history was replaced](/docs/guides/installer/#if-sams-github-history-was-replaced)
- **Releases continue on the new history**, starting with v2026.12.19.1 (the same files as
  v2026.12.19).

Also for self-hosters and admins:

- **The installation service page has tabs** (v2026.12.18): **Overview** (the build, the deployed
  version and **Check for an update**), **Source**, **Agents** and **Settings**. It opens at once and
  fills each tab in as it loads; long lists, such as recent agent calls, show the newest entries
  with the rest folded away. A tab with something that needs you carries a dot.
  → [Come back later](/docs/guides/installer/#come-back-later)
- **Takeover accepts a renamed migration** (v2026.12.21): it no longer refuses a deployment whose
  database applied the storage-relief migration under its old number, `0138`.
  → [Move an existing SAM to the installer](/docs/guides/installer/#move-an-existing-sam-to-the-installer)
- **Admin → Logs filters by level again.** Choosing a level such as **error** failed with a
  Cloudflare API error; it now returns the matching logs (v2026.12.16).
- **Deploy Production runs only when you start it**: it has no automatic trigger at all. No action
  needed.
- **`LIBRARY_MAX_DIRECTORIES_PER_PROJECT` is gone** with the folder limit; a value you set is
  ignored.
- **New Worker variables bound Files browsing of SAM-native repositories**
  (`ARTIFACTS_BROWSE_*`), with defaults that need no change.
  → [Project Files configuration](/docs/guides/project-files/#configuration-self-hosting)

## Earlier: 8 – 15 December 2026

### For everyone

- **Stop a chat from its workspace, then carry on.** On a workspace's own page, the chat's row
  in **Sessions** has a working stop button again (it used to answer "Agent session not found").
  Closing the chat's tab stops it too. A chat whose agent isn't running shows its state instead,
  such as **stopped** or **sleeping**, with no stop button. Type your next message as usual: SAM restarts the same agent, with its conversation
  and files, and then sends it. If the agent can't be restarted, nothing is sent and your message
  stays in the box with the reason.
  → [Agent chat in a workspace](/docs/guides/creating-workspaces/#agent-chat-in-a-workspace)
- **Sleep says why it didn't.** When you select **Sleep** and it can't finish right now, the chat
  tells you why instead of a generic error: for example, another sleep is already running, the
  snapshot is still saving, or the files are over the snapshot size limit.
  → [Sleep didn't finish](/docs/guides/session-troubleshooting/#sleep-didnt-finish)
- **Chats sleep cleanly more often.** A link a browser leaves in the home directory (Chromium and
  Playwright create one) no longer stops a chat from saving a complete snapshot, and a large home
  directory no longer times out while it uploads. Both used to leave chats awake until SAM put them
  to sleep without their files.
  → [SAM could not save a complete snapshot](/docs/guides/session-troubleshooting/#sam-could-not-save-a-complete-snapshot)
- **An Inbox reply that doesn't reach the agent comes back.** A reply still waiting to be delivered
  after two minutes returns to **Needs you** as **Reply not yet delivered**, so you know to
  check the chat. Text replies to a working agent join its current turn.
  → [Reply to an item](/docs/guides/inbox/#reply-to-an-item)
- **Deleted projects stay deleted.** A project you deleted could come back a few minutes later
  under the same name, holding its old workspaces. It no longer does, and it leaves the sidebar and
  the dashboard as soon as you delete it.
- **An Instant chat whose agent fails to start no longer keeps its container running.** If the
  agent refuses its first start, for example because its credential expired, the task shows as
  failed, and SAM saves the workspace's files and releases the container. Fix the credential, then
  send a message: the chat wakes with its files and a fresh agent.
  → [Instant sessions](/docs/guides/instant-sessions/#starting-a-chat-is-durable)
- **Pausing an app deployment finishes in more cases.** **Pause** works after a first deploy that
  failed, and pausing on Google Cloud waits for the server to be deleted instead of ending in an
  error. Deleting a node releases only that server's disks, so the environment's saved volumes
  attach again when you **Start** it.
  → [Stop and start lifecycle](/docs/guides/app-deployments/#stop-and-start-lifecycle)
- **Agents' Library uploads are no longer refused** with "Another Library transfer is in progress"
  when nothing else is transferring.

### Model changes

- **Codex** adds GPT-6.3 Astra, GPT-6.2 Astra and GPT-6.2 Sol, on an upgraded Codex runtime. No
  profile's model changes by itself; pick one in the profile to use it. The same three models are
  also available through SAM's own AI proxy, for profiles that use SAM-managed AI.
  → [AI Agents](/docs/guides/agents/)
- **OpenCode** adds GPT-6.3 Astra, Muse Ember 1.1 Free (also on OpenCode Go), DeepSeek V4.1 Flash
  Ultra Fast, Flint 1.1 Free, Amazon Ergo 1.0 and Qwen3.8 Omni Flash. It drops Claude Sonnet 4.5,
  Flint 40B Free, Tinsel Alpha Free and Seaglass Alpha Free: check any profile that names one of
  these.

### For self-hosters & admins

**Releases are back.** A release is now the newest commit on `main` whose full test run passed,
tagged once a day, so it no longer depends on SAM's own production deploy succeeding (which had
held releases at v2026.11.24 for two weeks). What each one brings:

- **v2026.12.12**: everything listed after v2026.11.24 in the two cycles below, plus, from this
  cycle: Stop and carry on from a workspace, Sleep's reasons, cleaner sleeps, Inbox replies that
  come back, deleted projects staying deleted, Instant start failures, app deployment pauses,
  Library uploads, the Codex models, debugging-agent traces and the GitHub rate-limit fix. For the
  installation service: it updates itself, keeps its own copy of SAM's code, and has **Agent
  access** and **Staging mode** (all below). It is also the first release that can
  [take over a SAM deployed some other way](/docs/guides/installer/#move-an-existing-sam-to-the-installer).
- **v2026.12.13**: the installation service can create its own copy of SAM's code. On v2026.12.12
  the page says **Internal repo unavailable** with an HTTP 413 error, because Cloudflare's import
  refused a repository that large; from v2026.12.13 the service fills the copy itself, in pushes.
- **v2026.12.14**: the update check reads GitHub reliably, a **GitHub read token**, Workers Logs on
  the service, and takeovers that no longer stop on unused Pages build settings.
- **v2026.12.14.1**: VM agent builds identified by their content (see below), the OpenCode model
  refresh.

What changed in the installer's installation service, the page in your Cloudflare account where
you update SAM:

- **It updates itself.** After each successful install, update or takeover, the service replaces
  its own code with the version that ships with the SAM it just deployed. If that fails, your SAM
  is still deployed and the page says so. A service created before about 11 December 2026 does
  not have this yet, so updating SAM leaves it as it is.
  → [The service updates itself](/docs/guides/installer/#the-service-updates-itself)
- **Check for an update works when GitHub is busy.** The check no longer uses GitHub's anonymous
  API for the latest release, retries when GitHub rate limits it, and names the read that failed.
  If GitHub keeps refusing, add a read-only **GitHub read token** on the service page.
  → [How the update check reads GitHub](/docs/guides/installer/#how-the-update-check-reads-github)
- **It keeps its own copy of SAM's code** where your Cloudflare account has Artifacts, synced daily
  from GitHub, and builds from it. Without Artifacts, builds use GitHub as before.
  → [The installation's own copy of SAM's code](/docs/guides/installer/#the-installations-own-copy-of-sams-code)
- **SAM agents can deploy to it, if you let them.** Under **Agent access**, trust the projects
  whose agents may push code, deploy a commit and follow the build, using their workload identity.
  It is off until you turn it on, and only you can. **Staging mode** lets trusted agents deploy
  their own branches, for test installations only.
  → [Let SAM agents use the installation service](/docs/guides/installer/#let-sam-agents-use-the-installation-service)

Also for self-hosters and admins:

- **Expect your machines to be replaced once when you update to v2026.12.14.1.** A machine takes
  new work only while it runs the VM agent build your SAM expects, and that build is now named by
  a hash of the agent's own source. The first update to v2026.12.14.1 or later therefore counts as
  an agent change: busy machines finish their work, idle ones are shut down, and new work starts
  on fresh machines. After that, only updates that really change the VM agent do this. The node
  page no longer shows the agent's build date.
  → [When a machine can be shared](/docs/guides/compute-pools/#when-a-machine-can-be-shared)
- **The Deploy Staging workflow is gone.** SAM's own staging installations now deploy through their
  installation services. A staging environment of your own still deploys with `pnpm deploy:staging`.
  → [Local development](/docs/guides/local-development/)
- **Every debugging-agent run keeps a full, redacted trace**, successful or failed, for
  `operations.debugAgentTraceRetentionDays` (180 days by default). A superadmin reads them through
  `GET /api/admin/observability/debug-agent-traces`; there is no page for them yet.
  → [Full run traces](/docs/guides/reporting-issues/#full-run-traces)
- **GitHub sign-in rate limits no longer snowball.** When GitHub rate limits refreshing a user's
  GitHub token, SAM waits for the time GitHub asks instead of retrying every queued lookup.

## Earlier: 1 – 8 December 2026

### For everyone

- **Steer Claude Code again.** While Claude Code works, your message joins its turn by default,
  arriving between tool calls. It no longer cancels the commands Claude Code had queued, so the
  agent is no longer told you asked it to stop. Inbox replies reach a working Claude Code agent the
  same way. Use the stop button when you want it to stop.
  → [Sending a message while the agent works](/docs/guides/chat-features/#sending-a-message-while-the-agent-works)
- **Clear out your Inbox in a few taps.** The Inbox page has a search box and filters for
  project, type, what the agent is doing, and age, each showing how many items it would leave.
  You can group the list by project, type or chat. Select items (click their icons on a desktop,
  **Select** on a phone), a whole group, **Select all** that match, or a **Quick cleanup** such as
  **Results from finished agents**. **Archive N** then clears them with one **Undo**. Archiving
  still tells no agent anything, and permission, secret and approval requests are left out unless
  you tick **Also archive**.
  → [Clear many at once](/docs/guides/inbox/#clear-many-at-once)
- **See when an item was filed.** An open Inbox item's top line now ends with how long ago it was
  filed, such as **3h ago**; on a desktop, point at it for the exact date and time.
  → [Answer an item](/docs/guides/inbox/#answer-an-item)
- **Moving an MCP server to a new address asks for its secrets again.** When you edit an MCP
  server and change its URL's scheme, host or port, re-enter the bearer token and every header
  value you want to keep, or remove that authentication: SAM refuses an edit that would send a
  saved secret to a different server. Changing only the path keeps saved secrets.
  → [MCP servers](/docs/guides/mcp-servers/)

### For self-hosters & admins

There was no new release this cycle. Everything here, like the items listed after v2026.11.24
below, arrived in v2026.12.12.

- **Deploys no longer fail when your zone blocks GitHub's runners.** **Deploy Production** now ends
  with **Verify deployed commit**: it reads the API Worker's newest deployment from Cloudflare's
  account API and checks it is the commit you deployed, then tries `/health` as a best effort. A
  runner that gets a `403` challenge from your Cloudflare security rules no longer fails a
  deploy that worked. Deploys to other environments, such as staging, still run the stricter
  **Health Check** afterwards.
  → [Final check](/docs/guides/self-hosting/#final-check)
- **Reminder: API Worker traces drop to 10% sampling** once you update (merged 3 December and
  listed under the previous cycle). Logs stay at 100%, and a rate you set in
  `apps/api/wrangler.toml` still wins.
  → [API Worker tracing](/docs/guides/self-hosting/#api-worker-tracing)

## Earlier: 17 November – 1 December 2026

### For everyone

- **Reply to anything in your Inbox.** Every item with a chat behind it now ends with the chat's own
  message box: type, attach or dictate a reply and it goes to the agent's chat, marked **Re:** the
  item. The item waits under **Archived**, labelled **With the agent**, and comes back with a green
  dot and **The agent responded** when it answers. Replying to a pending permission declines it, and
  the box says so before you send. → [Reply to an item](/docs/guides/inbox/#reply-to-an-item)
- **Archive never tells the agent.** Archiving any item just takes it off your list: a question,
  review, result or task closes, a secret request closes as declined, an approval as denied, and a
  permission stays pending in its chat. It also pauses SAM's automatic check-ins on that chat.
  → [Archive](/docs/guides/inbox/#archive)
- **The Inbox header is one row**: the title, the filter chips and **⋯**, with **?** for a short note
  on what the Inbox holds. → [The list](/docs/guides/inbox/#the-list)
- **Library files open over the page you are on.** A Library link in the Inbox, a chat, an idea, the
  Comments page or a workflow opens the file in a preview; close it to get back to where you were,
  or choose **Open in Library**. → [Inbox](/docs/guides/inbox/#what-agents-file)
- **Your project's Overview starts with a short brief.** A few sentences written by SAM, with links:
  what is holding work up, what keeps failing, what landed. On a phone it is one line under **Needs
  you**; tap it to read the rest. **Running now** also lists every chat that is actually running
  (it could say nothing was running while agents worked), and each **Budgets** tile shows a short
  status such as **38% left** or **Out**. → [Project Overview](/docs/guides/project-overview/)
- **Insights has a People tab**: what is waiting on whom right now, how long reviews take to be
  picked up, and how often the first person asked answers. **Accounts** now shows, for each API key,
  an estimated spend and the spend and tokens per merged pull request.
  → [People](/docs/guides/insights/#people), [Accounts](/docs/guides/insights/#accounts)
- **Agents can read your project's numbers.** Ask an agent how a run went, which checks are flaky or
  which profile merges with least rework: it can read the same figures as Insights with its
  `project_insights` tool. → [SAM MCP tools](/docs/guides/agents/)
- **Signed in with an email code? Connect GitHub to work on GitHub repositories.** **Settings →
  GitHub → Connected accounts** has **Connect GitHub** (and **Connect GitLab**, where offered); SAM
  emails you a one-time confirmation first. The same applies if you signed in with Google. Setup asks you to do this before installing the GitHub App.
  → [Add a Repository](/docs/quickstart/#4-add-a-repository)
- **A clear message when SAM's own AI limit stops a chat.** If your daily token limit or monthly
  cost cap in **Settings → Usage** is reached, the chat shows **AI usage limit reached** instead of
  **Provider overloaded**, and says retrying won't help until the limit resets.
  → [AI usage limit reached](/docs/guides/session-troubleshooting/#ai-usage-limit-reached)
- **Start chatting in one click.** In a project with no profiles, if you have connected exactly one
  agent, **Start chatting with &lt;agent&gt;** in the chat or the Overview task box creates a profile
  for it and starts. → [AI Agents](/docs/guides/agents/)
- **Resume a chat that went to sleep at its account's limit.** The chat's owner can choose **Resume
  anyway** on the waiting notice after resetting the limit or turning on extra usage; SAM restores
  the session on the same account and profile.
  → [Waiting for a provider limit reset](/docs/guides/session-troubleshooting/#waiting-for-a-provider-limit-reset)
- **Download what a stopped chat saved.** If you started the chat, **Download saved work** above its
  conversation offers the capture's manifest and a Git bundle of the saved work, without waking it.
  → [Download retained work](/docs/guides/session-troubleshooting/#download-retained-work)

Also changed:

- **Messages you send early are kept.** A follow-up sent before a task's first machine is ready is
  delivered once it is, and a message sent while a chat waits for a provider limit is kept until the
  reset, without a **Wake failed**.
- **Agents' own reminders no longer count as failing automations** on the Overview and the
  Automation page. → [Scheduled actions](/docs/guides/scheduled-actions/)
- **Mistral Vibe follows the profile's permission mode**: Bypass Permissions, Accept Edits and Plan
  Mode map to Vibe's own modes, and Manual or Don't Ask to asking first.
  → [AI Agents](/docs/guides/agents/)
- **Amp chats, and chats using an MCP server configured without headers, no longer fail to start.**

### For self-hosters & admins

Which release brought what, if you update a self-hosted instance:

- **v2026.11.18**: everything on the previous cycle's v2026.11.18 line, plus Result items, Connect GitHub, the Overview brief, Insights People and API-key spend, the
  `project_insights` tool, **Resume anyway**, **Start chatting with &lt;agent&gt;**, Archive not
  telling the agent (questions and reviews), messages kept through provider-limit holds, Mistral
  Vibe permission modes, Infomaniak boot volumes.
- **v2026.11.19**: Admin **Stuck nodes**, one owner per Google Cloud workload identity pool,
  **Download saved work**, follow-ups held for the first machine, Archive for every kind of item,
  the Amp and MCP-header start fix.
- **v2026.11.20**: signup approval on by default, the accurate **Running now**, agents' own
  reminders no longer counted as failing automations, incident triage dispatching again.
- **v2026.11.21**: Inbox replies and the one-row header, Library previews, incident watching and
  spike escalation.
- **v2026.11.22**: the debug agent and AI proxy moved off retired Workers AI models.
- **v2026.11.23**: the agent model refresh, release of deployment servers deleted at the provider,
  DNS cleanup for released deployment nodes.
- **v2026.11.24**: project chats check access before streaming.
- **v2026.12.12** (the next release after v2026.11.24): installer takeover of an existing
  SAM, installation keys kept only in the API Worker, the AI spending ceiling on AI Gateway
  installations, **AI usage limit reached**, API Worker traces at 10% sampling.

What to do when you update:

- **New accounts now wait for approval.** Signup approval is on by default: new sign-ups are
  pending until an admin approves them in **Admin → Users**. Existing accounts are unaffected. To
  keep open sign-up, turn the switch off there or set `REQUIRE_APPROVAL=false`.
  → [Signup approval](/docs/guides/self-hosting/#signup-approval)
- **Installation keys leave Pulumi state.** On an installation deployed before 26 November 2026,
  the first deploy of a newer release removes the copies of its keys from its Pulumi state. Older
  state checkpoints (everything under `.pulumi/history/` and `.pulumi/backups/` in the deploy-state
  bucket, including those the update run writes) still hold copies; once the update works, delete
  them, but never `.pulumi/stacks/`.
  → [Updating an existing self-hosted instance](/docs/guides/self-hosting/#updating-an-existing-self-hosted-instance)
- **Moving off a GitHub fork.** Installing and updating through a fork's GitHub Actions is being
  retired. An installer from 27 November 2026 or later can take over the SAM a fork deployed, so it
  is updated from an installation service in your Cloudflare account. You put the installer in that
  account first, with [one command](/docs/guides/installer/#put-the-installer-in-your-account).
  Afterwards, disable the fork's workflows and retire its credentials. The fork keeps working until you move.
  → [Move an existing SAM to the installer](/docs/guides/installer/#move-an-existing-sam-to-the-installer)
- **Google Cloud workload identity.** A workload identity pool now has one owner: saving a
  credential for a pool someone else owns is refused. Setup now scopes access to your user; to narrow
  a connection made by an older SAM, re-run Google setup. → [Google Cloud](/docs/guides/google-cloud/)
- **Infomaniak nodes boot from an 80 GB volume** (`infomaniak.bootVolumeGb`), which counts against
  your Infomaniak block-storage quota. → [Infomaniak boot volume](/docs/guides/admin-settings/#infomaniak-boot-volume)
- **A per-user AI spending ceiling you set now takes effect on AI Gateway installations.** Before,
  `aiProxy.perUserMonthlyCostCeilingUsd` was not applied there. Once you update to a release that
  includes it, a user already over the ceiling for this month has SAM-funded model calls refused
  until the 1st (UTC). → [AI spending limit per user](/docs/guides/admin-settings/#ai-spending-limit-per-user)
- **API Worker traces drop to 10% sampling; logs stay at 100%.** Traces were most of the
  observability volume Cloudflare now bills beyond the included allowance. Every application log,
  errors included, is still kept. A sampling rate you set in `apps/api/wrangler.toml` still wins.
  → [API Worker tracing](/docs/guides/self-hosting/#api-worker-tracing)

Also for admins:

- **Admin → Infrastructure → Stuck nodes** lists nodes on the installation's own cloud account that
  SAM failed to tear down. After checking the provider's console, **Remove…** takes one off, with
  your note in the audit log. An agent may do it on a person's behalf by default
  (`operations.operatorNodeDeletionAllowAgentSessions`).
  → [Stuck nodes](/docs/guides/admin-settings/#stuck-nodes-on-sams-capacity)
- **AI spending limits bind within minutes on AI Gateway installations**, users' own caps included,
  instead of up to an hour after the limit was crossed.
  → [AI spending limit per user](/docs/guides/admin-settings/#ai-spending-limit-per-user)
- **App deployments clean up after themselves.** A deployment server deleted in the provider's
  console is released after two "not found" checks, and pausing or releasing a deployment node
  removes its app DNS records. → [App deployments](/docs/guides/app-deployments/)
- **Incident triage can mark a recurring signature as watching** (Operations project): SAM counts
  its recurrences instead of reopening it, returns it to pending if it spikes, and closes it after a
  quiet period. Incident triage dispatches again.
  → [Reporting issues](/docs/guides/reporting-issues/)
- **New Admin Settings** include the account-link confirmation lifetime
  (`security.accountLinkProofTtlSeconds`), the Overview brief (`overviewBrief.*`), Google Cloud
  workload identity pools (`gcpWif.*`), app-route DNS cleanup (`appRouteDns.*`), deleted deployment
  servers (`deploymentNodeExistence.*`), the Infomaniak boot volume (`infomaniak.bootVolumeGb`) and
  AI Gateway spend estimates (`aiProxy.costEstimateGatewayLagSeconds`).
  → [Admin settings](/docs/guides/admin-settings/)
- **The debug agent and the AI proxy default model** moved off retired Workers AI models
  (`DEBUG_AGENT_MODEL` is now DeepSeek V4.1 Flash, the AI proxy default Gemma 4 26B). A saved admin
  default that points at a retired model is ignored. → [Configuration](/docs/reference/configuration/)
- **Single-box builds are experimental.** The single-VM self-host build is not a supported way to
  run SAM; its notes moved to the end of the self-hosting guide.
  → [Single-box builds](/docs/guides/self-hosting/#single-box-builds-experimental)

### Model changes

- **The SAM assistant's default model** is DeepSeek V4.1 Flash 1017, replacing the retiring GLM 5.3
  Flash. → [SAM assistant](/docs/guides/sam-assistant/)
- **OpenCode** adds Gemini 4 Neon, GPT-6.2 Astra, GPT-6.2 Sol, Tidepool Alpha Free, Qwen4 Max Free and,
  on OpenCode Go, LongCat-2.5. It drops LongCat 2.5 Free, MiniMax M3.1 Flash Free, GLM-5.3-Flash
  Free, GLM-5, GLM-5.1, GLM-5.2, Gemini 3 Flash, Gemini 3.1 Pro Preview and Inkling 2 Small Free, and
  on OpenCode Go LongCat 2.5 Free, LongCat-2.0 and GLM-5.2. Check any profile that names one of
  these.
- **Mistral Vibe** adds DeepSeek V4.1 Flash 1017 (Preview); **Gemini CLI** adds Gemini 4 Neon.
- **Codex** keeps its current choices until its runtime supports GPT-6.2.

## Earlier: 10 – 17 November 2026

### For everyone

- **One Inbox for everything waiting on you.** Questions, permission requests, secrets,
  approvals, reviews and tasks from every project are in one list, with **Inbox** in the navigation
  and an inbox icon where the notification bell was. Answer from the item, with the answer buttons
  pinned at the bottom; the next item opens with a one-line receipt. **Archive** closes an item,
  with a few seconds to **Undo**. Other notifications are under **Updates**.
  → [Inbox](/docs/guides/inbox/)
- **SAM tells you when something of yours fails.** A task that couldn't start or stopped before
  finishing, a chat that couldn't wake, a sleep that may have lost work, an automation that keeps
  failing and an answer that never reached its agent each file a **Problem** in your Inbox, with the
  fix as its button (**Retry**, **Wake the chat**, **Resume**). It closes by itself once the thing
  recovers. → [Problems SAM files for you](/docs/guides/inbox/#problems-sam-files-for-you)
- **Permission requests, forms and sign-in links now notify you**, and open in your Inbox, so you
  no longer have to watch a chat to see that its agent is waiting.
  → [When the agent needs you](/docs/guides/chat-features/#when-the-agent-needs-you)
- **Agents can hand you a task or ask for a review.** Work only a person can do, such as adding a
  production secret, arrives as a **Task**; something to evaluate arrives as a **Review** with
  **Looks good**. To give a teammate a task, ask the agent to assign it to them.
  → [Tasks for people](/docs/guides/inbox/#tasks-for-people)
- **Agents put their answers in your Inbox.** When you ask an agent for something, its answer or
  finished work arrives as a **Result**: the outcome in one plain sentence, then the details.
  **Got it** closes it without waking the agent; **Reply** sends it your reply while it is still
  running (after it finishes, **Open chat** takes Reply's place). Every item now comes with brief,
  easy-to-read context, formatted with lists and bold where it helps. Agents are told
  nobody reads their chat, to file only what is worth your time, and to file nothing for routine
  runs or work another agent handed out. The content-free "Agent finished — your turn" update is
  gone. → [What agents file](/docs/guides/inbox/#what-agents-file)
- **Projects open on their Overview.** Opening a project shows **Needs you** (the first items of its
  Inbox) above what is running, this week's numbers, budgets, automations and recent work, with a
  task box that starts work without leaving the page. Chat is one tap away: **Chat** in the project
  navigation, or the **Chat** button in the phone app bar.
  → [Project Overview](/docs/guides/project-overview/)
- **Insights shows how work moves.** A new project page: the median time from idea to merged pull
  request, how often CI passes first try, how long questions wait for a person, why runs stopped,
  flaky checks. **Agent setups** compares profiles, skills or models by how often their runs merge
  without rework, and **Accounts** shows which accounts carried the work and when they ran out.
  → [Insights](/docs/guides/insights/)
- **Every task has a receipt.** **Receipt** in the chat's tool rail shows how the run ended, where
  its time went, whether its first push passed CI, and its tokens per model, with an estimated cost
  for runs on an API key. → [Run Receipt](/docs/guides/chat-features/#run-receipt)
- **Run one chat on another account.** When you have several accounts for an agent, **To** says
  which one a new chat will run on (for example **on Work Max**); select it to pick another for this
  chat only. A chat's details show the account it ran on, why, and what it actually ran with (model,
  effort, permissions, skill). → [Using another account for one chat](/docs/guides/agents/#using-another-account-for-one-chat)
- **Agents ask for secrets in the chat.** A card with a secure field lets you save an API key or
  token the agent needs; the agent never sees the value. Codex chats show the card too.
  → [Let the agent ask you for a secret](/docs/guides/secret-execution/#let-the-agent-ask-you-for-a-secret)
- **Decide which policies every agent reads.** On **Agent Context → Policies**, set a policy to
  **On demand** so agents get only its title until a task matches it, and see how many characters
  your pinned policies add to every session. → [Agent Context](/docs/guides/agent-context/)
- **Connect Slack, or any service that signs its webhooks.** A webhook automation can verify Slack
  or HMAC signatures, so a mention of your Slack app can start an agent.
  → [Webhook triggers](/docs/guides/webhook-triggers/)
- **The compute pool decides the cloud and region.** Projects and agent profiles no longer have
  provider and location settings. The pool editor lists machines by region, lets you switch a whole
  cloud account off, and adds nothing on its own.
  → [Compute pools](/docs/guides/compute-pools/)
- **Comments you quoted are highlighted** in the chat and in Library files; click one to open its
  thread. → [Collaboration](/docs/guides/collaboration/)
- **A task waiting for a usage limit can be cancelled**, or started anyway by its owner, from the
  chat. → [Waiting for a provider limit reset](/docs/guides/session-troubleshooting/#waiting-for-a-provider-limit-reset)

Also changed this week:

- **The manual "create workspace" screen is gone.** Workspaces come from chats; its old address
  opens **Nodes**. → [Workspaces](/docs/guides/creating-workspaces/)
- **Google Cloud nodes hold more workspaces**: boot disks grow with the machine (20 GB per vCPU,
  50 GB minimum), and a regional quota refusal skips only that region and machine family.
  → [A task skipped a region](/docs/guides/google-cloud/#a-task-skipped-a-region-or-failed-with-quota--exceeded)
- **A pool whose machine list failed to refresh says so** and keeps working from the list it last
  read. → [Pool states](/docs/guides/compute-pools/#pool-states-and-what-to-do-about-them)
- **Codex runs your repository's hooks** in SAM sessions. → [OpenAI Codex](/docs/guides/agents/#openai-codex)
- **The sign-in page waits for your instance** to say which sign-in options it has, instead of
  briefly showing a GitHub button that might not work.
- **A task waiting on a usage limit is no longer failed as "stuck"** when the limit resets.
- **A VM chat whose sleep saved no recovery point wakes again.** Every wake of such a chat used to
  fail; the agent now starts fresh in a new workspace and rebuilds its context from the transcript.
  → [Continue from the transcript](/docs/guides/session-troubleshooting/#sam-could-not-save-a-complete-snapshot)

### For self-hosters & admins

Which release brought what, if you update a self-hosted instance:

- **v2026.11.10**: pool region rows and account switches, the optional VM Cloudflare Tunnel
  transport, the sign-in page waiting for its options.
- **v2026.11.12**: signed webhooks, agent secret requests, Cloudflare Tunnel hardening, provider-limit
  **Cancel task** / **Start anyway**, agent sign-in to test instances.
- **v2026.11.13**: session details configuration, secret cards for Codex.
- **v2026.11.14**: per-chat account choice, comment quote highlights, deploys wait for container
  rollout, portable deployment build contexts.
- **v2026.11.15**: setup closes on owned installs, Admin Integrations source labels and **Clear**,
  Google Cloud boot disk sizing and quota handling.
- **v2026.11.16**: the Inbox in the web app, the Project Overview, Cloudflare Container deployment
  builds, container image reuse, the provisioning attempt deadline.
- **v2026.11.18**: Overview as the
  landing page, Problems, agent inbox tools and tasks for people, Insights (Flow, Agent setups,
  Accounts), run receipts, Health & cost, Pinned / On demand policies, Codex repository hooks.

Also for admins:

- **Check that your setup is closed.** After you sign in as the first superadmin, `/api/setup/status`
  should answer `410`. → [Verification](/docs/guides/self-hosting/#verification)
- **Admin → Health & cost** shows what the installation's machines and Cloudflare account cost, with
  a daily Cloudflare estimate (needs **Account Analytics → Read** on the Worker's token).
  **Admin → Analytics** no longer has the funnel, geography and retention views.
  → [Health & cost](/docs/guides/admin-settings/#health--cost)
- **Admin is grouped** into **People**, **Platform**, **Spend and health** and **Operations**;
  Settings is under **Platform**. A stored setting that is no longer valid is flagged, and the
  others still load.
- **Admin → Integrations** shows where each value comes from (stored in SAM, the Worker environment,
  or not configured) and can **Clear** a stored one.
- **Optional VM tunnels**: set `VM_AGENT_TRANSPORT=cloudflare-tunnel` and grant the token
  **Cloudflare One Connector: cloudflared → Edit** to have new VMs connect outbound only.
  → [Self-hosting](/docs/guides/self-hosting/)
- **Deploys wait for container rollouts** to finish, and skip rebuilding container images that did
  not change. → [Deploys wait for container rollout](/docs/guides/self-hosting/#deploys-wait-for-container-rollout)
- **Installations without Workers AI** hide the microphone and the agent model settings instead of
  offering controls that fail. → [AI models for agents](/docs/guides/ai-models-for-agents/#for-administrators)
- **New Admin Settings** include the inbox's limits and timings (`inbox.*`), on-demand policy
  budgets (`instructions.*`), the provisioning attempt deadline
  (`operations.nodeProvisioningAttemptDeadlineMs`), Google Cloud boot disks
  (`gcpCatalog.bootDiskGbPerVcpu`, `gcpCatalog.bootDiskMinGb`) and the deployment build executor
  (`deployments.buildExecutor`). → [Admin settings](/docs/guides/admin-settings/)

Nothing needs doing when you update: every new permission and setting above is optional.

### Model changes

- **Claude Sonnet 4.5** is marked deprecated and **retires on 30 November 2026**: move profiles off
  it.
- Added **Mistral Large 4** and **Z.ai GLM 5.3 Flash** for Vibe (**Mistral Large 3** is now
  **Mistral Large (latest)**), **Gemini 4 Carbon** and **Hydrogen** for Gemini CLI, and for OpenCode
  Gemini 4 Carbon and Hydrogen, Claude Fable 5.2, Muse Ember 1.0, Qwen4 Max and several free
  models; **Crouton Alpha** was removed. → [Choosing a model](/docs/guides/agents/#choosing-a-model)

## Earlier: 3 – 10 November 2026

### For everyone

- **Claude Fable 5.2.** Anthropic's newest frontier model (1M-token context) is selectable for
  Claude Code in an agent profile and through the SAM AI proxy. Sessions that start after the
  update run a Claude Code version that supports it. → [Agent profiles](/docs/guides/agents/#agent-profiles)
- **Install your own SAM from the browser.** The installer signs in with Cloudflare, builds a
  complete SAM in your account in about half an hour, then hands you a setup link, and later offers
  updates. No GitHub fork or secrets to copy. You run the installer in your own Cloudflare account:
  one command puts it there.
  → [Install SAM with the installer](/docs/guides/installer/)
- **SAM sets you up on your first visit.** It asks only what your instance leaves open (where agents
  should work, where your code should live), connects your agent, creates your first project and
  its first profile, and opens the chat. **Complete Setup** in the sidebar picks it up again.
  → [Let SAM set you up](/docs/quickstart/#2-let-sam-set-you-up)
- **Projects without GitHub.** Where your instance offers it, **Let SAM keep it** creates a Git
  repository for a new project in your Cloudflare account. The Dashboard's button is now **New
  Project**. → [Quickstart](/docs/quickstart/#4-add-a-repository)
- **Sign in with an emailed code**, where your instance can send email: **Email me a sign-in code**,
  then the 6-digit code. It works for accounts that already exist.
  → [Sign in](/docs/quickstart/#1-sign-in)
- **See how much is left before you pick a profile.** A ring around each profile in the new-chat
  picker shows the usage left on its account, words appear when it's low or out, used-up profiles
  fold into **Out for now**, and SAM can offer a profile on another account with room. The
  **Profiles** page shows each profile's resources and usage in one table.
  → [Usage limits](/docs/guides/agents/#usage-limits)
- **Change the model or effort for one chat** under **Chat options** (the sliders button by **To**),
  without editing the profile. → [Choosing a profile for a new chat](/docs/guides/agents/#choosing-a-profile-for-a-new-chat)
- **Steer a busy agent.** While Claude Code, supported Codex or SAM OpenCode builds work on an updated host, your message tries to join their
  current turn by default; Claude Code receives it between tool calls without cancelling any. Tap the **Steer** chip to **Queue** it for after the turn instead. A
  message with files always queues, and if the agent can't take it mid-turn it is sent next; the
  label under the message says which happened.
  → [Sending a message while the agent works](/docs/guides/chat-features/#sending-a-message-while-the-agent-works)
- **A new look for chat**, with glass panes over a dark green background. Agent replies no longer
  sit in bubbles, the session list puts **Needs attention** first, then **Awake**, **Sleeping** and
  **History**, and on a phone the header is one row (tap the title for the chat's details) and a
  button hides everything but the conversation.
  → [The chat header](/docs/guides/chat-features/#the-chat-header),
  [Switching between chats](/docs/guides/chat-features/#switching-between-chats)
- **Messages SAM adds to a chat are one-line notices** you can expand, and an agent's
  `request_human_input` question appears in the conversation as a card you can answer there.
  → [Messages from SAM](/docs/guides/chat-features/#messages-from-sam)
- **Check attachments before you send.** Attachments show as preview cards; tap one to see the image,
  video or text, and any file name is accepted (it is renamed to safe characters).
  → [Attach files to a message](/docs/guides/chat-features/#attach-files-to-a-message)
- **Google Antigravity** joins the agents, with Gemini models and a Gemini API key.
  → [Google Antigravity](/docs/guides/agents/#google-antigravity)
- **See your machines and what runs on them.** The **Nodes** page names each machine by its
  hardware and shows each session's live CPU and memory against what SAM set aside, and the new
  **Map** shows how your projects, chats and machines connect.
  → [What each machine is using](/docs/guides/compute-pools/#what-each-machine-is-using),
  [Account Map](/docs/guides/account-map/)
- **Choose which cloud account a pool tries first.** With **Provider order**, SAM starts new machines
  on the first account and falls back to the next when one can't (out of capacity or quota).
  → [Provider order](/docs/guides/compute-pools/#provider-order)

Also changed this week:

- **Stopping a workspace takes seconds**, not around half an hour.
- **A wake that stopped partway now ends** with "The last wake attempt stopped without finishing"
  instead of showing that it's waking for ever; send a message to try again.
  → [Wake failed](/docs/guides/session-troubleshooting/#wake-failed)
- **The default disk is 15 GB** (it was 40 GB). Set **Disk (GB)** for large builds.
  → [Machine sizing](/docs/guides/creating-workspaces/#machine-sizing)
- **Finished chats go to sleep sooner.** A VM chat whose agent has done no work for 15 minutes now
  sleeps, even though the agent still checks in with SAM (Instant chats keep their one-hour idle
  window), and work the agent left running in the background keeps it awake for up to two hours.
  → [Sleep and wake](/docs/guides/instant-sessions/#sleep-and-wake)
- **New machines aren't refused for being busy setting up,** and work goes to the reusable machine
  with the shortest setup queue. A fresh machine no longer fails its own first task.
- **Codex runs without its apps and plugins** unless you turn them on in its config file, and a
  Codex chat on a pinned account keeps refreshing that account, not your default.
  → [OpenAI Codex](/docs/guides/agents/#openai-codex)
- **Another agent's words never appear as yours.** Messages between agents, and prompts an agent
  scheduled, arrive as notices from SAM. → [Scheduled actions](/docs/guides/scheduled-actions/)
- **Agents see fewer, grouped SAM tools** (`ideas_read`, `tasks_read` and so on, with a `method`).
  The old tool names still work, so existing skills and instructions keep running.
  → [MCP tools](/docs/guides/agents/#mcp-tools)
- **Hosted trials have ended.** Old `/try` links say so and point to self-hosting.

### For self-hosters & admins

Which release brought what, if you update a self-hosted instance:

- **v2026.11.04**: workspace stop in seconds, lifecycle latency monitoring, the first Operations
  debugger tools.
- **v2026.11.05**: SAM Glass chat, live steering, the Nodes page, Operations approvals in chat.
- **v2026.11.06**: Google Antigravity, the Account Map, event delivery steers by default.
- **v2026.11.07**: Profiles page usage, provider-limit **Resume task**, bounded automatic sleep.
- **v2026.11.08**: Chat options, provider order and fallback (API), the Google Cloud live catalog,
  grouped MCP tools, SAM notice rows.
- **v2026.11.08.1**: the installer with prebuilt release artifacts, usage left in the new-chat
  picker, one memory policy for placement.
- **v2026.11.09**: the provider order editor, the 15 GB disk default, hosted trials removed,
  hardened deployment publishing.
- **v2026.11.10**: the new first-run setup and onboarding, email sign-in, SAM-hosted repositories
  during onboarding, Claude Fable 5.2 (it also brought the first items of the next cycle: pool region
  rows, the optional VM tunnel transport and the sign-in page change).

Also for admins:

- **Operations debugger tools** let agents in the Operations project read across the fleet and ask
  to run approved actions, which superadmins approve on a card in the chat or in **Admin →
  Approvals** (new notification type **Approval Needed**). Off until you set
  `operations.debuggerTools`. → [Operations debugger tools](/docs/guides/admin-settings/#operations-debugger-tools)
- **Hosted trials are gone**: **Admin → Trials** and `trials.enabled` are removed, and the deploy
  deletes the `TRIAL_CLAIM_TOKEN_SECRET` and `ANTHROPIC_API_KEY_TRIAL` secrets and drops every
  `TRIAL_*` variable.
- **New Admin Settings** include stale agent turns (`operations.sessionStaleTurnNoWorkMinutes`),
  placement replans (`operations.workspacePlacementMaxRejections`), deployment publish jobs
  (`deployments.publishJobStallMs`, `deployments.publishJobDeadlineMs`) and Google Cloud machine
  types (`gcpCatalog.machineTypes`). → [Admin settings](/docs/guides/admin-settings/)
- **Workspace credentials now end with the workspace**: a stopped, sleeping or deleted workspace's
  AI proxy and MCP tokens are refused, and a restarted workspace gets new ones. Upgrade very old VM
  agents before restarting their workspaces. → [Security](/docs/architecture/security/)
- **Refresh your VM agents** to get the deployment publish fencing.
  → [Publish-agent rollout compatibility](/docs/guides/app-deployments/#publish-agent-rollout-compatibility)

### Model changes

- Added **GPT-6.1 Terra** for Codex and **Gemini 4 Argon** for OpenCode.
- **Gemini 2.5 Pro and Flash** are marked deprecated and route to newer models on 1 December 2026.
- **Vibe GLM 5.2** was removed; **Mistral Medium 3.5** moved to a **Legacy (Deprecated)** group.
  → [Choosing a model](/docs/guides/agents/#choosing-a-model)

## Earlier: 27 October – 3 November 2026

### For everyone

- **Choose which account each project and profile runs on.** Accounts you already connected can now
  be used anywhere: pin one to several projects with **Use in projects…** on its card in **Settings →
  Agents**, or pick it from a project's **Accounts** tab with **Use another account here**. **Make
  default** switches your default without signing in again, and a profile's **Account** section (or
  **Use in profiles…** on a card) runs one profile on a different account. Your choices only ever
  change your own work, even in a shared project. → [Common account tasks](/docs/guides/agents/#common-account-tasks)
- **Subscription sign-in from a project.** The project's **Accounts** tab offers the same guided
  Claude Code and Codex sign-in as your settings. The account it connects starts out used only by
  that project, and you can pin it to others later. Any member of a shared project can pin their own account there.
  → [Using another account in one project](/docs/guides/agents/#using-another-account-in-one-project)
- **Clearer Claude sign-in failures.** An incomplete code, a code from an older sign-in tab, a
  rejected code, a timeout and a network problem each say what happened, with **Try again**.
  → [Connecting a subscription with guided sign-in](/docs/guides/agents/#connecting-a-subscription-with-guided-sign-in)
- **Read an agent's whole question from a notification.** **Read question & context** opens the full
  question with the messages before it, and you can answer it right there.
  → [Inbox](/docs/guides/inbox/) (the question reader was replaced by the Inbox on 2026-11-16)
- **A waking chat says why it is waiting**, for example that the cloud provider is out of capacity or
  your account is at its server limit, and when SAM tries next.
  → [Recovery is in progress](/docs/guides/session-troubleshooting/#recovery-is-in-progress)
- **Remove a node SAM can't delete.** If SAM can't prove which cloud account owns a server and you
  already deleted it in the provider's console, **I already deleted this server** on the node's page
  removes the node. → [A node won't go away](/docs/guides/session-troubleshooting/#a-node-wont-go-away)
- **Stopped machines no longer stay billed indefinitely.** A stopped workspace machine whose cleanup
  stays blocked is retired after 30 minutes, unless something on it still needs it, and the node
  shows **Cleanup blocked since…** with the reason meanwhile.
  → [A node won't go away](/docs/guides/session-troubleshooting/#a-node-wont-go-away)
- **A pause that didn't finish stays visible.** A deployment whose pause stopped partway says **Pause
  didn't finish** and offers **Pause again**, instead of claiming it's paused.
  → [If pausing doesn't finish](/docs/guides/app-deployments/#if-pausing-doesnt-finish)

Also changed this week:

- **OpenCode is now v2.2.5**, and OpenCode chats on Gemini models work with SAM's tools instead of
  failing every prompt. → [OpenCode](/docs/guides/agents/#opencode)
- **A machine at 80% disk takes no new work** (it was 90%), so SAM may start a new machine instead.
  → [Compute pools troubleshooting](/docs/guides/compute-pools/#troubleshooting)

### For self-hosters & admins

Which release brought what, if you update a self-hosted instance:

- **v2026.10.28**: the 80% disk limit.
- **v2026.10.29**: deployment teardown recovery, the GitHub webhook change, eviction recovery settings.
- **v2026.10.30**: one accounts experience, Claude sign-in fixes.
- **v2026.10.31**: project sign-in, stranded VM retirement, API Worker tracing, read deadlines,
  `include=recent`.
- **v2026.11.01**: existing accounts in projects, OpenCode v2.2.5, Gemini tool schemas.
- **v2026.11.02**: **Make default**, profile accounts, the question reader.
- **The first release after v2026.11.02**: **I already deleted this server** and the wake wait
  reasons.

- **API Worker tracing is on at 100% sampling.** From 1 December 2026, Cloudflare counts stored
  traces toward your account's observability allowances, so decide on a sampling rate before then.
  → [API Worker tracing](/docs/guides/self-hosting/#api-worker-tracing)
- **New Admin Settings**: blocked VM cleanup (`operations.nodeCleanupBlockedRetirementMs` and two
  alert intervals), eviction recovery retries, and **Read deadlines** (`performance.*`). A node SAM
  keeps because it can't prove who owns it shows up in **Admin → Errors**.
  → [Blocked VM cleanup](/docs/guides/admin-settings/#blocked-vm-cleanup)
- **A failed GitHub webhook now fails** instead of being acknowledged and lost. GitHub doesn't retry
  it, so after an outage use **Redeliver** in the GitHub App's webhook log.
  → [Triggers](/docs/guides/triggers/)
- **API change:** `GET /api/projects/:id` returns empty `recentSessions` and `recentActivity` unless
  you add `?include=recent`. → [API reference](/docs/reference/api/)

Database migrations run in the deploy pipeline, and there are no new secrets.

## Earlier: 20 – 27 October 2026

### For everyone

- **Accounts, organized by agent and by cloud.** **Settings → Agents** shows each agent's accounts
  (your default, pinned to a project, or unattached) above its defaults, and **Settings →
  Infrastructure** does the same for cloud accounts. The **Cloud Provider** and **Connections** tabs
  are gone (old links redirect), and the raw credential records stay under **Settings → Advanced**; a
  project's **Connections** tab is now **Accounts**.
  → [Connecting Agent Accounts](/docs/guides/agents/#connecting-agent-accounts)
- **One Automation page.** **Automation** in the project navigation replaced the separate **Events**
  and **Triggers** pages. It shows what needs your attention first, what's coming up, every
  automation in plain words ("When X → do Y"), workflows, recent runs, and what agents are waiting
  for. **New automation** sets one up in four steps; old links still work.
  → [Automation](/docs/guides/scheduled-actions/)
- **Ideas follow their work.** An idea's state now comes from the chats and pull requests working on
  it: **In progress**, **In review**, **Merged**, and so on. The Ideas list opens on **Needs you**, with
  each question, stopped run or merged pull request and its next step as a button. Each idea has a
  page with the plan, its work, notes from people and agents, and related files. **Start work**
  replaces **Execute**: pick who works on it and add a note. → [Ideas](/docs/guides/ideas/)
- **See what a chat is connected to.** **Related** in the tool rail lists the ideas, library files
  and pull requests a chat touched, pull requests show their state and checks, the header shows
  **Working on** with the idea's name, and a library file says which chat uploaded it.
  → [Related Work](/docs/guides/chat-features/#related-work)
- **Pick who does the work before you type.** A new chat shows your recent profiles as cards under
  **Who should take this?**, and **To** above the message box opens every profile, with ones you
  never pick hidden on request. A skill now only changes what it sets, so the profile's agent runs
  unless the skill picks one (skills saved before 21 October may still set one).
  → [Choosing a profile for a new chat](/docs/guides/agents/#choosing-a-profile-for-a-new-chat)
- **Read a comment where it was made.** Opening a chat comment from the **Comments** page, or from
  a comment or mention notification, shows the conversation opened on the words the comment is
  about, highlighted, with the thread beside it on a desktop or in a sheet on a phone.
  → [Read a comment in its conversation](/docs/guides/collaboration/#read-a-comment-in-its-conversation)
- **Workflows you can follow.** Ask an agent to plan multi-step work as a workflow, including steps
  that wait for an event such as CI finishing, and follow each run under **Automation → Workflows**.
  → [Workflows](/docs/guides/workflows/)
- **Busy GitHub automations queue events** (since 27 October). An event that arrives while a GitHub
  automation is busy waits its turn instead of being skipped, and **Keep issue and PR follow-ups in
  one chat** sends a new comment on an issue to the chat already working on it.
  → [When a GitHub trigger is busy](/docs/guides/triggers/#when-a-github-trigger-is-busy)
- **Agents can call other AI models.** Agents can call Cloudflare-hosted models while they work, for
  example asking a decision model a yes/no question or transcribing a recording, within a monthly
  limit you set in project settings. → [AI models for agents](/docs/guides/ai-models-for-agents/)
- **A clearer Deployments page.** Each environment is one page: what's running in one sentence,
  problems with their fixes, recent deploys with the steps the server reported, then settings,
  addresses, saved data, and Pause or Delete. **Ask an agent** opens a chat with the request already
  written. → [App Deployments](/docs/guides/app-deployments/)
- **A private SAM assistant (preview).** Turn on **SAM assistant** at the top of **Settings**, then ask
  what needs your attention, or have it start, follow up on, or stop work in a project. Stopping work
  or answering an agent waits for your confirmation, and its answers count toward your AI usage.
  → [SAM Assistant](/docs/guides/sam-assistant/)
- **Your AI app can do more with SAM.** Through the Connector, Claude or ChatGPT can read an agent's
  whole replies, follow a whole team of agents, schedule work, read coordination channels, and
  interrupt an agent without stopping its chat. Refresh SAM in the app's connector settings to see
  the new tools. → [Use SAM from Claude and ChatGPT](/docs/guides/sam-connector/)
- **Use a short-lived identity instead of a stored key.** An agent can run a command with a SAM-signed
  token that a service such as Vault, AWS or Google Cloud is set up to trust.
  → [Workload identity](/docs/guides/workload-identity/)
- **Workspaces moved under Infrastructure.** **Infrastructure** in the main navigation opens the
  Nodes page, where each machine lists its workspaces; the Workspaces page is gone.
  → [Using a Workspace Directly](/docs/guides/creating-workspaces/#using-a-workspace-directly)

Also changed this week:

- **Project setup sets the project's default agent**, which automations and tasks without a profile
  use; change it in **Project Settings → Agents → Default Agent Type**.
- **Agents can wake less often for busy channels.** Ask an agent to follow a channel "at most every
  10 minutes" and later messages arrive together.
  → [Messages between agents](/docs/guides/agents/#messages-between-agents)
- **A deployment stuck after a failed placement recovers** (since 22 October): ask an agent to deploy
  again, or Pause then Start.
  → [Recovering from a failed release](/docs/guides/app-deployments/#recovering-from-a-failed-release)
- **Agents get the idea they're working on**, and can look up the chats, files and pull requests
  linked to it.

### For self-hosters & admins

Releases: Automation, the SAM assistant and Connector interrupt in **v2026.10.21**; the new-chat
picker and skill fix, workflows, the Infrastructure navigation and SAM's live answers in
**v2026.10.22**; AI models for agents, deployment recovery and setup's default agent in
**v2026.10.23**; the comment reader, linked work, pull request tracking, workload identity, the
Deployments page and agent email in **v2026.10.24**; the idea page, Start work and derived idea
states in **v2026.10.25**; the Connector's whole messages, schedules and channels, wake intervals
and the model list in **v2026.10.26**. The GitHub trigger queue and agent email's DNS approval come
in the first release after v2026.10.26.

- **Agent email (preview).** Give the deploy token **Zone Settings**, **Email Routing Rules** and
  **Email Sending** edit permissions, deploy, then turn it on in **Admin → Integrations → Agent
  email**, approving any change to your main domain's DNS.
  → [Turn on agent email](/docs/guides/email-triggers/#turn-on-agent-email-admins)
- **AI models for agents** are billed to your Cloudflare account, up to $5 per project a month by
  default ($50 at most); `aiModels.enabled` in **Admin → Settings** turns them off.
  → [AI models for agents](/docs/guides/ai-models-for-agents/)
- **SAM assistant** is off until each person turns it on; setting `operations.samOperatorDisabled` to
  **Enabled** turns it off for everyone. It uses `SAM_MODEL`; the current default is DeepSeek V4.1
  Flash 1017 on Workers AI. See the [current assistant configuration](/docs/guides/sam-assistant/#for-self-hosters).
- **Workload identity** tokens come from `https://api.<your-domain>/oidc`, which the services that
  trust them must be able to reach. Their lifetime is `operations.workloadIdentityTokenTtlSeconds`
  (5 minutes).
- **Existing GitHub automations start queueing** busy events (50 events, 24 hours each). The most a
  trigger can set is an **Admin → Settings → Operations** limit (1,000 events, 30 days).
- **New Admin Settings groups**: Chat, AI models, Email, and Operations limits for workflows, linked
  work, pull request tracking, the GitHub queue, workload identity and the SAM assistant.
  → [Admin Settings](/docs/guides/admin-settings/)

Database migrations run in the deploy pipeline, and there are no new secrets.

### Model changes

Codex's older models are relabelled: **GPT-5.5 (API key only)** and **GPT-5.2 (Deprecated for
ChatGPT sign-in)** are now under **GPT-5.5 / 5.2 (Legacy)**, and **GPT-5.4** and **GPT-5.4 Mini** say
**(API key only)**: they don't work with a ChatGPT subscription. In OpenCode, Zen adds **Muse Wonder**
and **Flint 40B Free** and drops **LongCat 2.5 Preview Free**, **DeepSeek V4 Flash Vision Exp**,
**Space Bunny Free** and **Claude Sonnet 4**; Go adds **Iceman Contributor Free**, **Gemini 4
Argon**, **Kimi K3.1 Pro** and **MiniMax M3.1 Flash** and drops **LongCat 2.5 Preview Free**,
**Space Bunny** and **Gemini 4 Argon Contributor**. Mistral Vibe's **Z.ai GLM 5.2** retires on
31 October 2026. A profile set to a model that left the list keeps it as a custom model, so choose
again if the provider no longer offers it. See [Choosing a model](/docs/guides/agents/#choosing-a-model).

## Earlier: 13 – 20 October 2026

### For everyone

- **Work on a chat together.** Anyone in a project can now comment on any message in any chat and
  @mention a teammate, and whoever can drive the chat can send a comment on to its agent. The person
  who started a chat can share it with a teammate for 5 minutes to an hour, so they can drive it while
  you're away, on your accounts.
  → [Work together in a chat](/docs/guides/collaboration/#work-together-in-a-chat)
- **Ask the agent for a pull request.** SAM no longer commits, pushes, or opens pull requests for you
  at the end of a turn or a task: the agent does, when it's told to. Say "…and open a pull request"
  in your message, or put it in a profile's **System Prompt (append)**. A Task's agent is still told
  to push its branch before it finishes.
  → [Where the work lands](/docs/guides/idea-execution/#where-the-work-lands)
- **A usage limit pauses the work instead of failing it.** When Claude Code or Codex hits its plan's
  limit mid-task, or a provider's rate limit says when it resets, on your own subscription or key (or
  a project credential), the chat says **Waiting for provider limit reset at…**, rests (usually
  asleep), and carries on by itself after the reset (unless it ends up **Blocked**).
  → [Waiting for a provider limit reset](/docs/guides/session-troubleshooting/#waiting-for-a-provider-limit-reset)
- **A workspace whose snapshots keep failing is shut down instead of left running.** After three
  failed attempts or 15 minutes, SAM stops the idle workspace and says in the chat what was kept.
  Changes that no successful snapshot saved can be lost, so push work you want to keep. Send a
  message to carry on in a fresh workspace. (Until 20 October, a session with no safe recovery point
  kept its workspace running.)
  → [SAM could not save a complete snapshot](/docs/guides/session-troubleshooting/#sam-could-not-save-a-complete-snapshot)
- **Fork straight from an archived or expired chat.** Its message box becomes a **Fork** box: type
  what's next, and a new chat starts with the old one's recent history.
  → [Fork an archived or expired chat](/docs/guides/chat-features/#fork-an-archived-or-expired-chat)
- **Attach files to a sleeping chat.** Files wait until you send, and are delivered once the chat has
  woken. Pasting 4,000 characters or more makes a text file, and you can send files with no message.
  → [Attach Files to a Message](/docs/guides/chat-features/#attach-files-to-a-message)
- **Secret variables stay out of the agent's shell.** A variable marked **Secret** now shows as a
  placeholder, and the agent runs commands that need it with `exec_with_secrets`.
  → [Run commands with secrets](/docs/guides/secret-execution/)
- **A plainer compute pool page.** Your pool reads as one sentence plus the machines it allows, and
  editing is one row per machine type with a chip per region. → [Compute Pools](/docs/guides/compute-pools/)
- **Model changes** for Claude Code, OpenCode, and Gemini CLI. → [Model changes](#model-changes-1)

Also changed this week:

- **Some VM chats stuck on "SAM spent the wake retry budget for this sleep snapshot." wake again.**
  If an earlier failed wake had left the chat tied to a deleted workspace, sending a message now
  wakes it (since 19 October). → [Wake failed](/docs/guides/session-troubleshooting/#wake-failed)
- **An agent moved off a VM that ran short of memory carries on in a Chat too**, not only in a
  Task, if it was in the middle of something.
- **An answered permission card stays where it was asked**, instead of following you to the bottom of
  the chat.
- **Empty machines are released.** A VM SAM provisioned that has no workspace left now always gets
  its warm window and is then deleted, instead of sometimes running until someone noticed.
- **Git in a workspace copes with short SAM outages**, and losing access to a repository takes
  effect on the next Git command. → [`git push` or `gh` can't authenticate](/docs/guides/session-troubleshooting/#git-push-or-gh-cant-authenticate)
- **A GitHub event whose run fails to start is retried** for about two hours, and **Redeliver** in
  GitHub never starts a second run. → [When a trigger runs](/docs/guides/triggers/#when-a-trigger-runs)
- **Agents can take over a pull request they didn't open** and record that they're responsible for
  it, which other agents can look up.
  → [Pull requests an agent takes over](/docs/guides/agents/#pull-requests-an-agent-takes-over)
- **Agents waiting on CI use exact event names** (`check_suite.completed` + `workflow_run.completed` by default, with the full commit SHA; `check_run.completed` is opt-in for early per-job failure);
  bare names like `check_run` never matched.

### For self-hosters & admins

**Update to v2026.10.17 or later.** Cloudflare's R2 API now rejects the CORS request that releases
up to v2026.10.16 send, so their deploys stop at **Configure R2 CORS**
([Troubleshooting](/docs/guides/self-hosting/#deploy-fails-at-configure-r2-cors-http-400-code-10029)).
Shared chats, comments on teammates' chats, and the shut-down of workspaces whose snapshots keep
failing come in v2026.10.20.

- **Plan to update forward, not roll back.** Once v2026.10.18 or later has deployed, deploying an
  older release fails with "Deployed Durable Object migration tag "v22" is not present…". If a
  release misbehaves, update to a newer one.
  → [Update forward, not back](/docs/guides/self-hosting/#update-forward-not-back)
- **Admin → Settings** (from v2026.10.17) lets superadmins change sign-in providers, Connector
  limits, trials, and background jobs without redeploying, and collaboration limits from
  v2026.10.20. A value saved
  there wins over its GitHub Environment variable, so once someone saves, for example, the Connector
  switch, `CONNECTOR_ENABLED` no longer applies, and the `trials:enabled` KV switch only counts while
  no trials value is saved. → [Admin Settings](/docs/guides/admin-settings/)
- **Agents, not SAM, open pull requests, when asked** (from v2026.10.17). The GitHub App that self-hosted
  SAM creates can only read pull requests, so give it **Pull requests: Read and write** if you want
  agents to open them. VMs already running when you update keep publishing the old way until they're
  replaced. → [Let agents open pull requests](/docs/guides/self-hosting/#let-agents-open-pull-requests)
- **Empty VMs are cleaned up** (from v2026.10.17): an empty managed VM is gone within about an hour.
  The grace period before SAM catches a missed one is `NODE_EMPTY_WARM_HANDOFF_GRACE_MS` (30 minutes).
- **Secret variables are placeholders** (from v2026.10.14) for agents started after you update;
  `exec_with_secrets` needs nodes started after it.
- **Durable Object storage for MCP rate limits and workspace boot logs** (v2026.10.18; this
  migration is why you can't roll back). Until the release after v2026.12.28, your instance kept
  using KV for them unless someone ran the **Reliability Storage Activation** workflow; from that
  release it switches on its own (see the newer entry above).
- **New optional settings**, all with working defaults: GitHub trigger delivery retries
  ([`GITHUB_TRIGGER_RECOVERY_*`](/docs/reference/configuration/#github-trigger-delivery-recovery),
  set as `GH_TRIGGER_RECOVERY_*`), chat attachment limits
  ([`ATTACHMENT_*`](/docs/reference/configuration/#chat-attachments)), and archived-fork history
  (`ARCHIVED_FORK_HISTORY_MAX_CHARS`). The VM agent also has new defaults for Git credential retries
  (`GIT_TOKEN_*`, `GIT_CREDENTIAL_TIMEOUT`) and secret execution (`SECRET_EXEC_*`), but SAM doesn't
  pass these to the machines it starts, so the defaults apply (see
  [VM Agent configuration](/docs/reference/vm-agent/#configuration)).

There are no new secrets or Cloudflare token permissions, and the new database migrations run in the
deploy pipeline.

### Work together in a chat

Until now, only the person who started a chat could comment in it, and nobody else could steer its
agent. Now any project member can select **Comment** under a message, @mention a teammate (who gets a
**Mention** notification), and, if they can drive the chat, choose **Send to agent** so the comment
reaches the agent, labelled with who sent it.

To hand a chat over for a while, its owner selects **Share** in the tool rail, picks a teammate and
5, 10, 30, or 60 minutes, and confirms that the chat keeps running on the owner's accounts. The teammate gets a
notification, sees how long they have above the message box, and can message the agent (with files),
answer it, schedule messages, look through the repository's files and changes read-only, and
interrupt, sleep or archive the chat until the time is up or the owner revokes it. See
[Work together in a chat](/docs/guides/collaboration/#work-together-in-a-chat).

### SAM leaves publishing to the agent

Until 16 October, after every turn that ended without an error, SAM itself committed a Task's
changes, pushed its branch, and opened a pull request. Now nothing is published unless the agent
does it. SAM still creates the Task's `sam/…` branch and checks it out, tells a Task's agent to push
it before reporting the task complete, and keeps unpushed changes in the sleep snapshot for seven
days (unless snapshots keep failing; see above). Whether there's a pull request is up to you: ask for one. The completion notification links
one when the agent reports it. See [Where the work lands](/docs/guides/idea-execution/#where-the-work-lands).

### Model changes

Claude Code's list no longer shows separate "(1M context)" entries for **Claude Opus 4.8** and
**Claude Opus 4.7**: the regular entries are now labelled **(1M context)**, because those models have
it natively. If a profile used one of the removed entries, choose its model again. OpenCode's
built-in lists now match what OpenCode offers: on Zen, **Exo Free**, **Step 5 Preview Free**, **Ling
3.1 Flash Free**, **Ling 3.0 Flash Fin Free**, and **Muse Spark 1.3 Free** are gone and **Beam Free**,
**DeepSeek V4.1 Flash Free**, **Gemini 4 Argon**, **GLM-5.3-Flash Free**, and **Nemotron 3.5 Super VL
Free** are new; on Go, **DeepSeek V4 Flash**, **DeepSeek V4 Flash Vision Exp**, **MiniMax-M2.7**,
**Grok 4.6**, and **Step 5 Preview Free** are gone and **Beam Free**, **Step 5 Preview**, and
**Gemini 4 Argon Contributor** are new. Gemini CLI's 2.5 models are now listed as legacy. A profile
set to a model that left the list keeps it as a custom model, so choose again if OpenCode no longer
offers it. See [Choosing a model](/docs/guides/agents/#choosing-a-model).

## Earlier: 6 – 13 October 2026

### For everyone

- **Use SAM from Claude and ChatGPT.** Connect the AI app you already use to SAM, then ask it what
  needs your attention, start a chat in a project, reply to one, or answer an agent that's waiting
  for you, without opening SAM. → [Use SAM from Claude and ChatGPT](/docs/guides/sam-connector/)
- **Agents can set up automation for you.** Ask an agent to create a schedule, GitHub, or webhook
  trigger, and it appears on the project's **Automation** page like one you made yourself.
  → [Triggers](/docs/guides/triggers/#ask-an-agent-to-set-one-up)
- **A chat wakes up as it went to sleep.** A chat started since 7 October wakes with the agent,
  model, and permission mode it started with, and can still ask you for approval if it could before.
  A **Task** stays a Task after a wake.
  → [After a chat wakes from sleep](/docs/guides/agents/#after-a-chat-wakes-from-sleep)
- **Fork and Retry open instantly.** Fork no longer waits for an AI summary: the new chat is
  pre-filled with the old session's IDs, and its agent reads the original conversation itself.
  Retry pre-fills the original request. → [Conversation Forking](/docs/guides/chat-features/#conversation-forking)
- **An expired chat says so.** A chat that slept longer than its saved workspace is kept shows
  **Expired** and offers **Fork conversation** (since 16 October, a **Fork** box where the message
  box was), instead of failing when you try to wake it.
  → [Expired saved workspace](/docs/guides/session-troubleshooting/#expired-saved-workspace)
- **A failed wake keeps the chat asleep.** If a VM chat can't wake, it goes back to sleep on the
  same task and you can try again, instead of the task failing. → [Wake failed](/docs/guides/session-troubleshooting/#wake-failed)
- **SAM can once again move a session off a VM that runs short of memory.** The chat shows
  **Sleeping** for a moment and wakes on another machine with its files. These moves had been
  failing since 9 October.
  → [SAM moved the session to another machine](/docs/guides/session-troubleshooting/#sam-moved-the-session-to-another-machine)
- **New models.** Claude Haiku 5.5, and more OpenCode models. → [New models](#new-models)
- **A guide to the command line.** Install the `sam` CLI, sign in, and start, follow, and reply to
  work from a terminal or a script. → [SAM CLI](/docs/guides/cli/)

Also changed this week:

- **Archive works on sleeping VM chats.** It used to fail with "Task cannot be closed from status
  'sleeping'".
- **Sleeping Instant chats can be woken for the full seven days**, instead of only about four
  hours, and **Stop** and **Archive** finish reliably on them.
- **Long tasks that keep making progress are no longer stopped after eight hours.** They run until
  SAM's inactivity check or the 24-hour limit.
- **A new VM that fails to start gets another chance.** SAM retries its certificate and setup steps,
  then replaces the VM once, instead of failing the task on the first error.
- **Messages and events reach sleeping chats.** Wakes triggered by another agent's message, a
  scheduled action, or an event no longer fail at random, arrive as soon as the chat is ready, and
  one pending event no longer silences a chat for a day.
- **A sleep that can't finish ends visibly.** If SAM can't confirm a workspace stopped, the chat
  says so and ends, instead of promising a wake it couldn't guarantee.
  → [SAM could not finish putting the session to sleep](/docs/guides/session-troubleshooting/#sam-could-not-finish-putting-the-session-to-sleep)
- **Claude usage chips work.** Readings from many Claude Pro and Max credentials were being dropped,
  and the rest showed one limit without a percentage. The chip now shows the five-hour and weekly
  limits. → [Usage Limits](/docs/guides/agents/#usage-limits)
- **Messages between agents arrive as a notice from SAM.** The recipient's chat shows a SAM notice
  written for its agent, which you don't need to answer, and the conversation between the two
  agents is under the project's **Automation** → **Behind the scenes** → **Channels**. → [Messages between agents](/docs/guides/agents/#messages-between-agents)
- **A new Chat you start on a VM no longer waits** for another workspace on the same machine to
  finish building.
- **Messages with `@` and a word failed from 9 to 14 October.** A message with an email address
  (`bob@example.com`), a package name (`@types/node`), or a decorator (`@dataclass`) was refused
  with **Agent profile not found** unless the word named one of your agent profiles. Fixed on 14
  October: an `@` that doesn't name a profile is now ordinary text.
  → [Agent profile not found](/docs/guides/session-troubleshooting/#agent-profile-not-found-when-you-send-a-message)
- **Resource history is no longer counted twice when a workspace re-sends it.** The duplicate
  inflated the totals agents read with `get_resource_history` (now `sessions_read` method `resource_history`) and could drop that stretch's detail
  from the **Resources** panel. Sessions recorded before the fix keep the inflated totals and gaps.

### For self-hosters & admins

Update to v2026.10.15 or later: two regressions affect the releases in between.

- **Memory-pressure moves:** v2026.10.09 to v2026.10.12 can't move a session off a VM that runs
  short of memory. Fixed in v2026.10.13, which is also the first release in which a
  [sleep that can't finish](/docs/guides/session-troubleshooting/#sam-could-not-finish-putting-the-session-to-sleep)
  ends visibly.
- **`@` messages:** v2026.10.10 to v2026.10.14 refuse messages with `@` and a word, as described
  above. Fixed in v2026.10.15.

There are no new secrets or Cloudflare token permissions; the new database migrations run in the
deploy pipeline, and the deploy creates the Connector's storage.

- **Variables marked Secret are no longer in the agent's shell** (from v2026.10.14). In a workspace
  started after you update, the agent sees a placeholder instead of the value and runs commands that
  need it with `exec_with_secrets`, which only nodes started after the update support.
  → [Run commands with secrets](/docs/guides/secret-execution/)
- **The SAM Connector is on after you update** (from v2026.10.10). To keep it off, switch off
  **Enable Connector** in **Admin → Integrations → Connector**, or set the `CONNECTOR_ENABLED`
  GitHub Environment variable to `false` before you deploy (from v2026.10.17, the variable only
  applies while no value is saved in the app). Claude's and ChatGPT's servers must be
  able to reach your API, so a Cloudflare Access login wall or a WAF challenge in front of it stops
  connections. → [Self-hosted installations](/docs/guides/sam-connector/#self-hosted-installations)
- **Chats started before v2026.10.08 wake in Manual.** They have no recorded settings, so they wake
  asking for approval before changing anything (Codex agents never ask). If you haven't
  [turned agent requests on](/docs/guides/self-hosting/#let-agents-ask-in-chat), those requests are
  refused, so tell people to fork such a chat rather than keep using it.
- **Pending accounts are held back everywhere.** With signup approval on, an account waiting for
  approval can no longer use the SAM and project agent chats, manage API tokens, or open workspaces
  in the browser. → [Signup approval](/docs/guides/self-hosting/#signup-approval)
- **Keep anonymous trials off.** Every trial visitor runs under one shared account and can land on
  the same machine as another visitor, so per-user isolation doesn't separate them. (Anonymous
  trials were removed entirely in November 2026.)
  → [First Login & Admin Access](/docs/guides/self-hosting/#first-login--admin-access)
- **About 180 Worker variables left `wrangler.toml`.** They only repeated SAM's built-in defaults,
  so nothing changes when you deploy. If your fork edited one of those lines, syncing will conflict
  there; keep your value as described in [Worker Variables](/docs/reference/configuration/#worker-variables).
- **Superadmins hear when archiving stops.** When a project's archive circuit breaker opens, every
  active superadmin gets an **Operational Failure** notification linking to **Admin → Storage**, and
  the hourly storage measurement runs again.
  → [Storage and archive circuit breakers](/docs/guides/self-hosting/#storage-and-archive-circuit-breakers)
- **Agent messages travel over channels on every install.** The checked-in `wrangler.toml` turns on
  `AGENT_MESSAGE_CHANNELS_ENABLED`, unless your GitHub Environment sets it to `false`.
- **Removed:** `ACP_TASK_PROMPT_TIMEOUT` (long tasks now end only through the inactivity check or
  the 24-hour limit). If you set it, you can delete it.
- **New optional settings**, with working defaults, for retrying a VM that fails to start
  (`ORIGIN_CA_RETRY_*`, `ORIGIN_CA_REQUEST_TIMEOUT_MS`, `CLOUD_INIT_*`,
  `TASK_RUNNER_BOOT_MAX_REPLACEMENTS`, `TASK_RUNNER_FIRST_HEARTBEAT_TIMEOUT_MS`; see
  [Fresh VM boot recovery](/docs/reference/configuration/#fresh-vm-boot-recovery)) and for the
  Connector (`CONNECTOR_*`; see [SAM Connector](/docs/reference/configuration/#sam-connector)).
- **The Pulumi state repair workflow no longer prints raw state.** Its export shows resource counts
  and URNs only. If you ran it before v2026.10.07, delete those workflow runs: their summaries show
  the start of the raw state, which can include generated keys.

### New models

Profiles can now use **Claude Haiku 5.5 (1M context)** with Claude Code, and with OpenCode Zen and
OpenCode Go. SAM's built-in OpenCode list, which profiles pick from, also adds **Exo Free**,
**Step 5 Preview Free**, and **Mistral Large 4** on Zen and **Step 5 Preview Free** on Go; on Go,
**Space Bunny Free** is now **Space Bunny**, and Zen's **Fledge Alpha Free** is gone. (**Settings →
Agents** loads OpenCode's list live from models.dev.) Gemini CLI's **Gemini 3.7 Flash** is marked
deprecated: Google routes it to 3.8. A profile already set to a model that left the list keeps it,
shown as a custom model, so if a profile uses **Fledge Alpha Free**, or **Space Bunny Free** on
OpenCode Go, choose its model again: OpenCode no longer lists those IDs. See
[Choosing a model](/docs/guides/agents/#choosing-a-model).

## Earlier cycle: 29 September – 6 October 2026

### For everyone

- **Agents can stop and ask you.** When an agent wants permission, has a question, or needs you to
  open a sign-in link, a card appears in the chat, and the chat is marked **Needs input** in the
  session list. Answer on the card; the agent waits until you do. On self-hosted SAM this works once
  your operator turns it on. Sleep and wake now preserve the request settings of new sessions.
  → [When the Agent Needs You](/docs/guides/chat-features/#when-the-agent-needs-you)
- **Claude Code starts in Bypass Permissions.** A Claude Code agent with no permission mode set now
  works without asking, apart from a few safety checks (Codex never asks for permission). The
  always-ask mode is now called **Manual**: choose it, or **Plan Mode**, to approve changes yourself.
  New sessions keep their resolved mode when they sleep and wake. A mode saved earlier still applies, so if an agent asks when you
  don't expect it, check where its mode is set. → [Permission mode](/docs/guides/agents/#permission-mode)
- **See your subscription limits.** On a Claude, ChatGPT, or OpenCode Go subscription, a chip under
  the chat's title shows how much of each limit is used; select it for reset times.
  → [Usage Limits](/docs/guides/agents/#usage-limits)
- **Connection problems say what to fix.** When an agent's credential is missing or rejected, or its
  model isn't available to your account, the chat names the problem, and for a credential links to
  the page that fixes it.
  → [The agent or a tool can't sign in](/docs/guides/session-troubleshooting/#the-agent-or-a-tool-cant-sign-in)
- **Resources shows the whole session.** The **Resources** panel draws one timeline across every
  wake, with zoom, **Busiest moments**, the running tool's name when you read a moment, and memory
  split into what the work used and cache. → [Session Resource History](/docs/guides/session-resources/)
- **MCP servers can take an API-key header.** Add custom HTTP headers to an MCP server — Composio's
  `x-api-key`, for example — in personal or project settings.
  → [Adding a server](/docs/guides/mcp-servers/#adding-a-server)
- **A session whose snapshot keeps failing stops trying to sleep.** After three failed attempts or
  15 minutes, SAM either puts a VM session to sleep on a saved Git checkpoint and says what wasn't
  kept, or says it can't sleep and leaves it running — instead of retrying all day.
  → [SAM could not save a complete snapshot](/docs/guides/session-troubleshooting/#sam-could-not-save-a-complete-snapshot)
- **Copy your own messages.** Your messages now have **Info** and **Copy** buttons, like the agent's.
  → [Message Actions](/docs/guides/chat-features/#message-actions)
- **The session list keeps its order.** Chats are ordered by their latest message, so archiving or
  stopping an old chat no longer moves it to the top.
  → [Switching Between Chats](/docs/guides/chat-features/#switching-between-chats)
- **New models.** OpenAI **GPT-6.1 Sol** with Codex, **Claude Sonnet 5.5**, **Gemini 3 Flash
  Preview**, and more OpenCode Zen models. → [New models](#new-models-1)

Also changed this week:

- **Signing in with GitHub works again.** From 23 September to 1 October, signing in from a browser
  that wasn't already signed in failed with `unable_to_get_user_info`. Browsers that were already
  signed in kept working.
- **Idle VM sessions go to sleep again.** Their snapshots were too large to finish for big
  repositories, so idle sessions stayed awake and kept their machines running. Snapshots now leave
  out history that is already on your default branch, and a session awake for more than a day can
  still save one.
- **SAM stops nudging a stuck agent.** After three check-ins with no progress, SAM pauses its
  check-ins and posts what to look at, instead of nudging the agent all day.
  → [SAM paused automatic check-ins](/docs/guides/session-troubleshooting/#sam-paused-automatic-check-ins)
- **A turn that hangs for hours is ended.** When a VM task or chat has been awake for more than four
  hours and the agent's turn has shown nothing for an hour, SAM checks it, and fails the task if the
  turn is clearly wedged. Pending requests are protected until their response deadline, and SAM
  tries to save a stalled task's workspace before removing it.
  → [SAM ended a stalled turn](/docs/guides/session-troubleshooting/#sam-ended-a-stalled-turn)
- **A message sent right after you stop the agent goes through.** A follow-up sent within about five
  seconds of stopping a prompt could be killed along with it, failing the task.
- **A sleeping VM conversation keeps its task.** Waking one used to create a new task behind the
  scenes, so a sub-task could lose its link to the agent that started it. Sleeping tasks now stay on
  the dashboard's **Active Tasks** list, other agents can still message them, and the agent that
  started one can stop it without waking it.

### For self-hosters & admins

**Decide on agent requests before you update.** Before v2026.10.01, SAM approved every permission
request automatically, whatever mode an agent was in. From v2026.10.01 each request goes to the
person running the chat — or, unless you turn agent requests on, it is refused, on new and updated
installations alike.

1. **Turn agent requests on first**, with three GitHub Environment variables
   ([Let agents ask in chat](/docs/guides/self-hosting/#let-agents-ask-in-chat)), so the update's
   deploy picks them up. If you leave them off, agents need **Bypass Permissions**, and Amp, Gemini
   CLI, and Claude Code in a devcontainer that
   [runs as `root`](/docs/guides/agents/#claude-code-asks-even-in-bypass-permissions) ask even then.
2. **Update to the newest release**
   ([Updating an existing instance](/docs/guides/self-hosting/#updating-an-existing-self-hosted-instance)).
   v2026.10.05 is the first where Claude Code agents with no mode set start in Bypass Permissions; on
   v2026.10.01 to v2026.10.04 they ask, and with requests off are refused every time. The check-in cap, usage chips, the Codex upgrade for GPT-6.1 Sol, and sleeping
   tasks on Active Tasks arrive in v2026.10.06.
3. **If you left requests off, find the saved modes that will be refused** — in profiles, skills,
   projects' **Agent Overrides**, and users' **Settings → Agents**, where saving on a release before
   v2026.10.05 stored the old always-ask default, now shown as **Manual**.
   [Let agents ask in chat](/docs/guides/self-hosting/#let-agents-ask-in-chat) has a query that
   lists them.

- **Fresh GitHub sign-ins fail on v2026.09.24 to v2026.10.01** (fixed from v2026.10.02).
- **Codex questions and links ship with the deploy.** Every deploy publishes SAM's own Codex build to
  your R2 bucket, and Instant images include it; Codex sessions use it once questions or links are
  on. No setup.
- **New limits**, with their defaults. The sleep-failure budget, `SESSION_SLEEP_FAILURE_MAX_ATTEMPTS`
  (3) and `SESSION_SLEEP_FAILURE_MAX_ELAPSED_MS` (15 min), can be set as GitHub Environment
  variables. The rest are read only from `[vars]` in `apps/api/wrangler.toml`, so changing one means
  editing your fork ([Worker Variables](/docs/reference/configuration/#worker-variables)): check-ins,
  `TASK_RECONCILIATION_MAX_CHECKINS` (3); stalled-turn checks, `STALLED_TASK_CLASSIFIER_*` (Workers
  AI, on); callback-token renewals, `RATE_LIMIT_CALLBACK_TOKEN_RENEWAL` (12 an hour); and
  `TASK_RUN_ABSOLUTE_CEILING_SLEEP_GRACE_MS` (1 h), the longest the 24-hour runaway-cost ceiling now
  waits for a sleep that keeps retrying.
- **Failed snapshot uploads are cleaned up.** Uploads from snapshot attempts that can never finish
  are deleted from R2 instead of piling up. Ones already left behind are not removed.
- **A project at the 10 GB storage cap can be recovered.** A superadmin API frees space by removing
  the search index of old, finished sessions.
  → [When a project reaches the 10 GB storage cap](/docs/guides/self-hosting/#when-a-project-reaches-the-10-gb-storage-cap)

Otherwise, updating needs no action: there are no new secrets, and the new database migrations run
in the deploy pipeline. `TASK_RUN_HARD_TIMEOUT_MS` is gone (it had no effect); if you set it, you can
delete it.

### Agents ask you before they act

Until this cycle, SAM approved every permission request an agent made, whatever its permission mode,
so "ask me first" did nothing. Now the request reaches you as a card in the chat: the command or
change the agent wants to make, and the agent's own choices — for Claude Code a command usually
offers **Yes**, **Yes, and don't ask again for …**, and **No**. Agents can also ask a question with a
short form (Claude Code's multiple-choice questions arrive this way), and a tool can send you a
sign-in link to open.

Only the person who started the chat can answer, each request has a deadline shown on the card, and
an unanswered request counts as a no. No notification is sent: watch for **Needs input** in the
session list.

Because asking is now real, a Claude Code agent with no mode chosen starts in **Bypass
Permissions**. Pick **Manual** or **Plan Mode** to approve its changes yourself, or **Accept Edits** to
approve only the commands it runs. See
[When the Agent Needs You](/docs/guides/chat-features/#when-the-agent-needs-you) and
[Permission mode](/docs/guides/agents/#permission-mode).

### See how much of your subscription is left

Claude Max, ChatGPT plans, and OpenCode Go limit how much you can use in five hours, a week, or a
month. Until now you found out when the agent hit one and stopped. Now a chip under the chat's title —
for example `Claude · 5h 78% · Week 31%` — shows how much of each limit is used; select it for reset
times. The same chip appears on your credentials in **Settings → Advanced**, and agents can read the
numbers to pause work until a reset. See [Usage Limits](/docs/guides/agents/#usage-limits).

### Sleep gives up instead of looping

A session sleeps by saving a snapshot of its workspace. For a large repository that snapshot could
never finish, so idle sessions stayed awake, kept their machines running, and retried every few
minutes, sometimes for more than a day. Snapshots now leave out history that is already on your
default branch, which makes them small again.

If a snapshot still keeps failing, SAM stops after three attempts or 15 minutes. For a VM session
whose earlier snapshot saved the repository's exact commit and uncommitted changes, SAM sleeps the
chat on that and says in the chat what wasn't kept; waking it starts the agent fresh from the
transcript. Otherwise — and always for Instant sessions — the chat says SAM couldn't put it to sleep,
and the session keeps running until you act. See
[SAM could not save a complete snapshot](/docs/guides/session-troubleshooting/#sam-could-not-save-a-complete-snapshot).

### Resources shows the whole session

The **Resources** panel used to show one 15-minute slice at a time, which made it easy to misread a
long session. It now draws the whole session as one timeline across every wake, from per-minute
summaries, and fetches 5-second detail only when you zoom in. Hover or tap to read a moment,
including which tool was running; **Busiest moments** jumps to the peaks; and memory is split into
used (what the work needed) and **+ cache**. See
[Session Resource History](/docs/guides/session-resources/).

### New models

Profiles can now use OpenAI **GPT-6.1 Sol** with Codex (whether your ChatGPT plan can use it is up to
OpenAI), **Claude Sonnet 5.5 (1M context)** with Claude Code, **Gemini 3 Flash Preview** with Gemini
CLI, and GPT-6.1 Sol, Claude Sonnet 5.5, **Fledge Alpha Free**, and **Ling 3.1 Flash Free** with
OpenCode Zen. SAM also upgraded the Codex it
installs, so a profile set to GPT-6.1 Sol starts instead of being rejected. See
[Choosing a model](/docs/guides/agents/#choosing-a-model).

## Earlier cycle: 23–29 September 2026

### For everyone

- **A failed task keeps its work.** When a task fails while its workspace is still running, SAM
  snapshots the workspace and puts the chat to sleep instead of deleting it. Reply in the same chat
  to carry on with the files restored.
  → [When a task fails](/docs/guides/session-troubleshooting/#when-a-task-fails)
- **Wake failures tell you why.** A chat that can't wake is marked **Wake failed** in the session
  list, with a system message giving the reason.
  → [Wake failed](/docs/guides/session-troubleshooting/#wake-failed)
- **One page for when things go wrong.** [Session Troubleshooting](/docs/guides/session-troubleshooting/)
  covers wake failures, failed tasks, machines that stop responding, and interrupted messages, for
  Instant and VM sessions.
- **Switching chats no longer waits on the network.** Up to 20 recently opened chats open at once
  from a browser cache, load their newest messages first, and keep your unsent draft while you
  visit other chats.
  → [Switching Between Chats](/docs/guides/chat-features/#switching-between-chats)
- **The dashboard shows what's live.** **Active Tasks** shows your six most recently active tasks,
  instead of every conversation that is still asleep. → [Come back later](/docs/quickstart/#6-come-back-later)
- **Silent machines are cleaned up.** A VM that stops responding gets a notice in its chats after
  about 10 minutes and is deleted within about 30, instead of sitting unhealthy — and billed — for
  hours. → [SAM lost contact with the machine](/docs/guides/session-troubleshooting/#sam-lost-contact-with-the-machine)
- **Diagrams and PDFs render properly.** Mermaid diagrams are drawn as safe, static pictures;
  labels that used to be invisible in kanban, mindmap, and timeline diagrams now show; and library
  PDFs preview in Chrome and Edge. → [Diagrams](/docs/guides/chat-features/#diagrams)
- **Agent search finds more.** Searches match every word you give them, project-wide search can work
  through all archived history, and results say when they are partial.
  → [Finding Past Conversations](/docs/guides/chat-features/#finding-past-conversations)
- **New models.** Claude Opus 5.5; OpenAI GPT-6 Astra, Sol, and Luna, and GPT-5.2; Gemini 3.8
  Flash; current Mistral Vibe aliases; and a refreshed OpenCode list.
  → [Choosing a model](/docs/guides/agents/#choosing-a-model)
- **Long Instant sessions can still push.** `git` and `gh` stay signed in to GitHub past the first
  hour of an [Instant session](/docs/guides/instant-sessions/).

Also changed this week:

- **npm-based agents need Node.js 22 in VM workspaces.** Claude Code, Codex, Gemini CLI, OpenCode,
  and Amp now need Node 22 or newer (up from 20). If a devcontainer has an older Node, SAM installs
  Node 22 before starting the agent, which can change the `node` your project uses there.
  → [Choosing an environment size and profile](/docs/guides/creating-workspaces/#choosing-an-environment-size-and-profile)
- Waking a sleeping Instant session — whether it fell asleep on its own or you put it to sleep — no
  longer fails with _"The sleeping container runtime is gone and cannot wake in place"_.
- Messages no longer go missing from very long chats, and a chat you reopen within seconds shows
  the messages that arrived while it was closed.
- A task that finished or was cancelled can no longer be flipped to **failed** by a late report
  from its machine, and an agent's `complete_task` pull-request link is now saved on the task.
- Tasks waiting in the queue for a machine start as soon as one frees up.
- An agent that is still making progress on a long job is no longer cancelled, or failed as
  _"Agent became unresponsive after SAM check-in"_. An agent that answers a check-in by asking you a
  question counts as having responded, and stopping a task yourself no longer records it as
  unresponsive.
- On Hetzner, a sleeping VM conversation no longer fails to wake when Hetzner refuses its machine
  because the account's vCPU quota is used up. SAM waits for capacity or, in a pool whose exhaustion
  policy is **Fallback chain**, tries permitted machines that need fewer cores but still fit the
  work. A waking VM conversation also prefers the region it last ran in, but can use a healthy
  machine elsewhere unless a region was pinned.
- Editing an agent profile on a phone no longer loses focus or your typing mid-edit, and the
  **Description** field is now a multi-line box.

Removed: the legacy per-node workspace caps (`maxCoTenants`, "max workspaces per node"). The chat's
infrastructure details no longer print "up to N workspaces per node", and the CLI's
`--max-co-tenants` flag now fails with an explanation. Machine sharing is decided by CPU, memory,
and disk alone — see [Compute Pools](/docs/guides/compute-pools/).

### For self-hosters & admins

- **Clear a stuck archive migration.** **Admin → Storage** lists failed, poisoned, and frozen
  migrations, with an **Abandon** button that works from a phone.
  → [Storage and archive circuit breakers](/docs/guides/self-hosting/#storage-and-archive-circuit-breakers)
- **Unresponsive VMs are released.** Silent workspace VMs are drained after 10 minutes and deleted
  within 30; fleet-wide silence holds everything instead. Settings: `NODE_UNHEALTHY_*`.
  → [Self-Hosting](/docs/guides/self-hosting/#unresponsive-machines-are-released-automatically)
- **Model-tier limits are enforced.** A per-user `allowedModelTiers` restriction now actually blocks
  SAM-mode models outside those tiers, and the native Anthropic route honours
  `AI_PROXY_ALLOWED_MODELS`. → [Admin AI Allowances](/docs/reference/api/#admin-ai-allowances)
- **Spending on summaries and voice is capped.** Fork/Retry summaries (30 per hour) and voice
  transcription (30 per minute) are rate-limited per user: `RATE_LIMIT_SESSION_SUMMARIZE`,
  `RATE_LIMIT_TRANSCRIBE`. (Since 9 October, Fork and Retry no longer generate summaries, so
  `RATE_LIMIT_SESSION_SUMMARIZE` is gone.)
- **Setup stops echoing secrets.** Saving the `/setup` wizard no longer returns the platform secrets
  in its response.
- **Fewer duplicate error drafts.** Automated triage groups recurring errors that differ only in
  numbers, IDs, or timings into one draft Idea.
- **Archive drain three times faster.** The ProjectData archive sweep claims a session every 20
  minutes instead of hourly: `PROJECT_DATA_ARCHIVE_GLOBAL_SWEEP_INTERVAL_MS`,
  `PROJECT_DATA_ARCHIVE_DAILY_WRITE_BUDGET`.
- **Quieter idle checks.** Projects no longer wake every minute to re-check idle workspaces;
  inconclusive checks back off to six hours: `WORKSPACE_IDLE_BACKOFF_BASE_MS`,
  `WORKSPACE_IDLE_BACKOFF_MAX_MS`.

**Updating to any release from this cycle needs no action**, though on v2026.09.24 to v2026.10.01
signing in with GitHub fails in a browser that isn't already signed in, so update to v2026.10.02 or
later instead.
There are no new secrets or bindings,
and the new database migrations run in the deploy pipeline. Two things are worth a look. A
`PROJECT_DATA_ARCHIVE_GLOBAL_SWEEP_INTERVAL_MS` or `PROJECT_DATA_ARCHIVE_DAILY_WRITE_BUDGET` variable
in your GitHub Environment overrides the faster archive defaults. And if you set
`MAX_WORKSPACES_PER_NODE` anywhere, it has no effect and can be deleted: machines are shared by CPU,
memory, and disk alone.

### A failed task no longer throws its work away

A task can fail for reasons that have nothing to do with the work itself: the provider's usage
limit ran out, or a question the agent asked you expired. Until now SAM deleted the workspace on
the spot, taking uncommitted changes with it.

Now the failure goes through the same sleep path as a finished task. SAM lets the agent's current
turn end, snapshots the workspace, and puts the chat to sleep. The failure card stays, but so does
the composer: reply, and the same chat wakes with its files restored. Reply rather than using
**Retry**, which starts a new chat without them. When SAM can't keep the workspace, the chat says
so and why.

See [When a task fails](/docs/guides/session-troubleshooting/#when-a-task-fails).

### When a chat can't wake, it says why

A wake that failed used to disappear into retry state: you sent a message to a sleeping chat, and
nothing happened. Now the chat gets a system message starting **Wake failed:** with the reason,
and the session list marks it **Wake failed** in red until you reply.

The reason decides what to do next. Most causes you can fix, then send your message again: a
removed cloud credential, a compute pool that no longer allows a matching machine, a wake still
waiting for server capacity when your message's hour ran out, or a burst of failed attempts that
clears after 15 minutes. A few mean the saved session can't be restored, such as an expired
snapshot, and then the answer is to fork the chat.
[Wake failed](/docs/guides/session-troubleshooting/#wake-failed) covers each reason.

### Switching chats no longer waits on the network

Moving between chats in a project used to leave the previous chat on screen while the next one
loaded, and a chat you had left for five minutes was fetched from scratch — up to 50,000 messages.

Now up to 20 chats you opened in the last 24 hours paint immediately from a cache in your browser
and refresh in the background. Every chat opens on its newest 500 messages; scroll up, or select
**Load earlier messages**, for older history, and jumping to a comment or timeline entry loads
what it needs. An unsent message stays with its chat while you look at others. The cache belongs to
your account and is deleted when you sign out.

See [Switching Between Chats](/docs/guides/chat-features/#switching-between-chats).

### The dashboard shows what you're actually working on

A conversation stays active while it sleeps, so it can be woken for up to a week. The dashboard's
**Active Tasks** list used to show all of them — dozens of dormant conversations burying the two
that were running.

It now shows your six most recently active tasks, ranked by their latest message, with a dot that
reads **Active**, **Working**, **Idle**, or **Sleeping**. A task you just submitted ranks by when it
started, so it isn't pushed off by older conversations. See
[Come back later](/docs/quickstart/#6-come-back-later).

### Machines that stop responding are released

A VM could lose contact with SAM and sit marked unhealthy for hours: no new work landed on it, its
agents could not report back, and it still counted against your provider quota until someone
deleted it by hand.

Now SAM acts on the silence. After about 10 minutes every chat on the machine gets a message
starting **"SAM lost contact with node"** and SAM asks those sessions to sleep. It deletes the
machine once they are all asleep, or after about 30 minutes at the latest, and fails any task still
running there, naming the lost node. A node you delete yourself cancels its tasks instead of failing
them. This covers the cloud VMs SAM runs for workspaces, including ones created from the **Nodes**
page; machines you enrolled yourself are left alone.

See [SAM lost contact with the machine](/docs/guides/session-troubleshooting/#sam-lost-contact-with-the-machine).

### Diagrams render safely, and PDFs preview in Chrome

Agents write the diagrams and files you open, so SAM now treats everything it renders from them as
untrusted. Mermaid diagrams in chat and in markdown files are drawn with plain SVG text and cleaned
before they reach the page, so a diagram cannot run code or switch HTML back on through its own
settings. A side effect is legibility: labels that were invisible in kanban, mindmap, and timeline
diagrams now show, and wrapped labels read as whole words to screen readers and find-in-page. Math,
Venn member lists, and architecture-diagram text icons need HTML labels, so their text no longer
appears.

Library PDFs now open in the browser's own PDF viewer in Chrome and Edge too; before, Chromium
refused to show them.

See [Diagrams](/docs/guides/chat-features/#diagrams) and
[Security](/docs/architecture/security/#agent-written-files-and-diagrams).

### Search handles long questions and the whole archive

Ask an agent to find an old discussion and it now searches for every word you give it. A long
question used to fail outright; now it works, though a few distinctive words still find more.
Project-wide search can work through every archived conversation in pages instead of stopping at a
fixed number, and each result says when it is partial, so "nothing found" in a very large project
is no longer mistaken for proof.

See [Finding Past Conversations](/docs/guides/chat-features/#finding-past-conversations).

### New models in the picker

Profiles can now use **Claude Opus 5.5** (1M-token context); OpenAI's **GPT-6 Astra**, **Sol**, and
**Luna**, and **GPT-5.2**, with Codex; **Gemini 3.8 Flash** with Gemini CLI; and Mistral's current
`-latest` aliases with Vibe. SAM also updated the agents it installs so Opus 5.5 runs instead of
being rejected by an older Claude Code. Several older OpenAI models are no longer listed for Codex —
`o3`, `o4-mini`, GPT-4.1 and 4.1 mini, GPT-5 mini, GPT-5.3 Codex, GPT-5.4 Pro and Nano, and GPT-5.5
Pro. A profile already set to one keeps its setting, shown as a custom model.

If a model you want isn't in the list yet, type its ID — see
[Choosing a model](/docs/guides/agents/#choosing-a-model).

## Earlier cycle: 16–23 September 2026

### For everyone

| Change                                      | What users notice                                                                                                                                                                                                                   | Where to use it                                                                                              |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| **Sessions show what they used**            | A **Resources** panel with CPU, memory, and I/O history for a session — including whether it was killed for running out of memory — that outlives the machine.                                                                      | Session tool rail → **Resources**; [Session Resource History](/docs/guides/session-resources/)               |
| **Long tool runs stop burying the chat**    | A run of consecutive tool calls folds into one card reading "N tool calls". Tap to expand; failures are counted in the text.                                                                                                        | Project chat and workspace chat; [Tool Activity Cards](/docs/guides/chat-features/#tool-activity-cards)      |
| **Events sit next to the conversation**     | The old "Events & schedules" header link became an **Events** button in the session tool rail that opens a drawer over the chat. The project Events page gained counts, state colours, empty states, and self-refreshing schedules. | Session tool rail → **Events** and Project → **Events** (both **Automation** since 20 October)               |
| **Sleeping chats are searchable**           | An agent asked to search the project now finds work in sessions that are asleep, not just ones that were stopped — which is most of your recent work.                                                                               | `search_messages` (agent tool; now `sessions_read` method `search`); not the chat-list search box            |
| **Wake puts you back on the same commit**   | A woken session restores the exact saved Git checkout — commit, branch, upstream, working tree, index, and clean local-only commits — or reports degraded recovery instead of quietly continuing somewhere else.                    | Any sleeping session                                                                                         |
| **One pool, two placement strategies**      | A compute pool now orders workspace machines and app-deployment machines separately, with a cap on how many nodes **Spread** may open per user.                                                                                     | Project → Settings → **Infrastructure**; [Compute Pools](/docs/guides/compute-pools/#the-four-policy-fields) |
| **Deployment size comes from the manifest** | The CPU and memory limits in your Compose services decide which machine a deployment lands on. Environment names do not.                                                                                                            | [App Deployments](/docs/guides/app-deployments/)                                                             |

### For self-hosters & admins

| Change                               | What it enables                                                                                                                                                                                                                                                                                                                      | Where to configure it                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| **One-click instance updates**       | An **Update Self-Hosted Instance** workflow fetches the latest upstream release, fast-forwards your fork, and deploys. Deploy Production's commit SHA input is now optional. (Removed with the 19 December 2026 history restart: [Forks can no longer sync with SAM](/docs/guides/self-hosting/#forks-can-no-longer-sync-with-sam).) | Actions → **Update Self-Hosted Instance**  |
| **Dated releases to update to**      | Upstream tags the latest successful production deploy daily as `vYYYY.MM.DD`, so "update to a known release" is a real option.                                                                                                                                                                                                       | GitHub releases on the upstream repository |
| **Storage controls in the admin UI** | **Admin → Storage** lists per-project storage telemetry and archive circuit breakers, with a **Close breaker** button that works from a phone.                                                                                                                                                                                       | **Admin → Storage**                        |
| **Errored deployments recover**      | An environment parked in `error` is visible to agent deploy tools again, so a new release can bring it back without manual database surgery.                                                                                                                                                                                         | Deployment environments                    |

### A session can now tell you what it used

Until now, "the agent died and I don't know why" had no answer you could check. Every VM-backed
workspace now records CPU, memory, disk I/O, and out-of-memory events, and keeps that record for
months after the machine is gone. Open **Resources** in the session tool rail to read it — the
amber OOM banner at the top is usually the whole answer.

[Session Resource History](/docs/guides/session-resources/) covers how to read the timeline, how to
turn a CPU peak into "how many cores was that", what the numbers deliberately cannot tell you, and
why [Instant sessions](/docs/guides/instant-sessions/) have no history at all.

### Long tool runs no longer bury the conversation

A typical agent turn is a sentence, then thirty tool calls, then another sentence. Rendering every
call as its own card pushed the agent's actual words off the screen.

Consecutive tool calls now fold into a single compact card reading, for example, `18 tool calls`.
While the run is live the card shows what is executing right now; when it ends, failures are named
in the text (`18 tool calls · 2 failed`). Tap the card to expand the individual calls, tap a call to
load its output. Nothing is fetched until you ask for it, so a 40-call run costs nothing to scroll
past. Documents an agent shares are never hidden inside a card. The same grouping applies in the
standalone workspace chat, not only project chat.

See [Tool Activity Cards](/docs/guides/chat-features/#tool-activity-cards).

### Events moved next to the conversation

Session events used to hang off a small "Events & schedules" link in the chat header — easy to miss,
and it navigated you away from the chat to find out what was scheduled against it.

There is now an **Events** button in the [session tool rail](/docs/guides/chat-features/#the-session-tool-rail)
that opens a drawer over the conversation, with Subscriptions, Schedules, and Watches for that
session, and a **View full page** link when you want the project-wide view.

The project **Events** page got the same attention: each section carries an icon and a live count,
schedules refresh themselves every 30 seconds while you are looking at them, state badges are
colour-coded consistently with the admin inspector, and each empty section explains what would
appear there instead of looking like a failed load.

Both became **Automation** on 20 October 2026; see [Automation](/docs/guides/scheduled-actions/).

### Search reaches sleeping sessions

SAM's chat search indexes conversations by stitching streaming tokens back into whole messages.
That pass used to run only when a session stopped, failed, or was cleaned up after going idle —
which excluded **sleeping** sessions, and sleeping is where most of your recent work lives.

The pass now also runs when a session goes to sleep, and it is incremental: each pass reads only
what was written since the last one, so indexing a long-running session stays cheap and a session
that sleeps and wakes repeatedly does not lose the messages in between. User messages written since
the last pass stay reachable through keyword fallback; streaming agent output is only searchable
once a pass has run.

Search got narrower in the same week too, and it is worth knowing: under storage pressure SAM now
prunes the search index for old terminal sessions to reclaim space, and a pruned session is never
re-indexed. See [Finding Past Conversations](/docs/guides/chat-features/#finding-past-conversations).

### Waking puts you back on the exact same commit

A snapshot used to capture the working tree and index. It now captures the **Git state**: the saved
`HEAD` commit, whether you were on a branch or detached, the canonical upstream metadata, the index,
the working tree, and any clean local-only commits.

Restore verifies the result. If SAM cannot recreate the saved commit and ref state, the wake reports
degraded recovery rather than silently continuing on a different commit — which is the failure mode
that quietly loses work, because everything looks fine until you push.

Plan for one trade-off: the repository bundle is captured first out of a shared snapshot budget
(256 MiB by default at the time), so a big working tree can crowd out the agent's own HOME state. Only commits
reachable from the saved `HEAD` are bundled, so work parked on another local branch is not
captured. If a session carries work you cannot lose, have the agent commit and push it.

Update, October 2026: the bundle no longer carries history that is already on your default branch.
That history is fetched from origin on wake, so repository history alone no longer crowds out
HOME.

See [Instant Sessions → What gets restored](/docs/guides/instant-sessions/#what-gets-restored).

### One compute pool, two placement strategies

Agent workspaces are bursty and short-lived; app deployments are steady and long-lived. Ordering
machines the same way for both was always a compromise.

A pool now has a **Workspace strategy** (default Balanced) and a **Deployment strategy** (default
Smallest fit), plus **Maximum nodes per user** — the point at which **Spread** stops opening
machines and starts packing, and a hard ceiling on managed workspace nodes under every strategy.
The credentials, allowed offerings, providers and regions stay shared: you curate one list of
machines and only the ordering differs by workload.

Deployment sizing is now driven by the `deploy.resources.limits` you declare per service in your
Compose manifest, summed across services. Environment names carry no weight — naming something
`production` does not buy it a larger machine than `preview`. SAM reuses a compatible deployment
node when the declared reservation fits, and otherwise provisions the smallest allowed machine that
can hold it.

Packing itself moved onto explicit resources at the same time. The legacy workspace-count and
memory-percentage gates no longer decide placement; declared CPU, memory, and disk reservations do,
with disk pressure and CPU saturation as backstops.

See [Compute Pools](/docs/guides/compute-pools/#the-four-policy-fields) and
[App Deployments](/docs/guides/app-deployments/).

### Updating a self-hosted instance is one workflow

Updating a fork used to mean syncing `main`, finding the exact 40-character SHA at the new tip, and
pasting it into Deploy Production — a step that was easy to get wrong and impossible from a phone.

Run **Actions → Update Self-Hosted Instance** instead. Leave `release` as `latest` (or name a
`vYYYY.MM.DD` tag), and the workflow fast-forwards your fork's `main` to that release and triggers
the production deploy. Upstream now tags the newest green `main` commit daily, so
those release tags exist to point at. If your fork carries local commits the fast-forward fails
loudly rather than doing something surprising — merge manually and use Deploy Production, whose
`target_commit_sha` input is now optional and defaults to your current `main` tip.

See [Self-Hosting → Updating an Existing Self-Hosted Instance](/docs/guides/self-hosting/#updating-an-existing-self-hosted-instance).

> This workflow was removed when SAM's git history restarted on 19 December 2026: see
> [Forks can no longer sync with SAM](/docs/guides/self-hosting/#forks-can-no-longer-sync-with-sam).

### Admins get a Storage page

When a project's archive drain fails repeatedly its circuit breaker opens and archiving for that
project stops until someone closes it. Nothing closes it automatically, and until now closing it
meant a hand-rolled superadmin API call from a desktop browser — so a stopped drain could stay
stopped long after the underlying bug was fixed.

**Admin → Storage** now lists storage telemetry and breaker state — the heaviest projects and any
open breakers, not an exhaustive list — with a **Close breaker** button that works on a phone. Closing a breaker resumes the scheduled sweep for that
project; it does not thaw migrations that were already frozen.

See [Self-Hosting → Storage and archive circuit breakers](/docs/guides/self-hosting/#storage-and-archive-circuit-breakers).

## Earlier cycle: to 15 September 2026

### For everyone

| Change                                | What users notice                                                                                                                                                                                             | Where to use it                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **Comments have somewhere to look**   | A **Comments** page in the project nav collects every thread from chat and the library in one place, grouped by whether it is waiting on you. Chat sessions gain a matching count chip and a comments drawer. | Project → **Comments**; chat session tool rail                                        |
| **Report an issue in-app**            | A **Report** button in the session tool rail, and a **Report this issue** link on the crash screen. You choose whether to attach technical context.                                                           | Session tool rail; crash screen                                                       |
| **Sessions survive runtime teardown** | Sleeping Instant and VM sessions wake from a seven-day snapshot instead of losing harness context or uncommitted work.                                                                                        | Project chat                                                                          |
| **Starting a chat is durable**        | Closing the tab while a chat is starting no longer strands it — the launch finishes server-side.                                                                                                              | Project chat                                                                          |
| **Work lands on its own branch**      | Task workspaces start checked out on the task's `sam/…` output branch, and publication is agent-directed.                                                                                                     | Submitted tasks and agent-dispatched work                                             |
| **Codex has its tools on Instant**    | Codex sessions on the Instant runtime now get SAM's MCP tools instead of silently starting without them.                                                                                                      | Any Codex profile                                                                     |
| **Library cards always render**       | A document an agent shares renders as a rich card no matter which agent sent it.                                                                                                                              | Project chat timeline                                                                 |
| **Machines come from a compute pool** | Workspaces are provisioned from the exact provider instance types your compute pool allows, and work states what it needs in vCPU, memory, and disk instead of a small/medium/large label.                    | Project → Settings → **Infrastructure**; [Compute Pools](/docs/guides/compute-pools/) |

### For self-hosters & admins

| Change                         | What it enables                                                                                                                                                 | Where to configure it                                              |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **In-app issue reporting**     | Route user reports into a project you watch. The feature stays hidden until you configure it.                                                                   | Admin → Integrations, with `PLATFORM_FEEDBACK_PROJECT_ID` fallback |
| **Automated error triage**     | SAM groups recent platform errors hourly and files deduplicated draft Ideas for them.                                                                           | `PLATFORM_FEEDBACK_TRIAGE_*`                                       |
| **Deployment diagnosis agent** | Superadmins can hand an error — or a whole time window — to an AI agent from **Admin → Errors**, and save the result as a draft Idea.                           | `DEBUG_AGENT_*`                                                    |
| **Durable diagnosis runs**     | A diagnosis keeps running if you close the tab, with a runs list, status, and retry.                                                                            | **Admin → Errors**                                                 |
| **Canonical compute pools**    | Project, user, and installation pools are reconciled from each credential's live provider catalog, with a placement strategy and an exhaustion policy per pool. | Project/Settings/Admin → **Infrastructure**; `CAPACITY_POOL_*`     |

### Report an issue without leaving SAM

When an agent misbehaves or a page crashes, you can file a report from where you are. Click **Report** in the session tool rail on the right edge of the chat, or use **Report this issue** on the crash screen.

SAM never attaches technical context silently. A consent checkbox lists the exact identifiers it would send — chat session, task, node, error, diagnosis — so you can see them before submitting. Leave it unchecked and only your words are sent. Server-side, references you don't have access to are dropped, and credential-shaped strings and email addresses are redacted from your text.

Reports become draft Ideas in a project the deployment nominates. If you don't see a Report button, this deployment hasn't configured one. See [Reporting Issues](/docs/guides/reporting-issues/).

### Persistent sessions recover from runtime loss

[Persistent sessions](/docs/guides/instant-sessions/) now use the same snapshot contract on Instant containers and standard VM workspaces. SAM checkpoints after idle turns and requires a verified final checkpoint before sleep. The snapshot contains the agent's home directory (including harness session state) and repository work in progress, so a replacement runtime can resume instead of starting blank. Credential files are deliberately excluded and re-provisioned fresh on restore.

VM compute is stopped after a successful sleep checkpoint and may be deleted normally. Users can also put an awake idle conversation-mode session with a workspace to sleep manually from the chat lifecycle control; task-mode sessions keep their task completion lifecycle. A same-chat follow-up atomically provisions one replacement workspace, restores the exact saved harness session, then delivers the queued message. Explicit archive remains destructive, appears after the reversible sleep boundary, and sleeping state expires after seven days.

What you actually see:

- A spinner reading **"Waking and restoring Instant session…"** — a wake or restore is under way. Wait rather than resending.
- A message that says your prompt **was saved but its outcome is unknown** — SAM deliberately does not replay it, because replaying a half-executed prompt duplicates commits and PRs. Read the transcript first, then decide whether to resend.
- A terminal **stopped** state, which closes the composer instead of offering retries against a runtime that can never come back.

Starting an Instant chat is now durable too: SAM accepts the session first and finishes the launch in the background, so closing the tab partway through no longer leaves a chat stuck in a queued state.

### Machines come from a compute pool

SAM no longer derives hardware from a `small` / `medium` / `large` label. Each scope — project,
user, and installation — has a **compute pool**: the concrete provider instance types SAM is
allowed to rent, discovered from your provider's live catalog. Work states what it needs (vCPU,
memory, disk, and optionally an exclusive machine) and SAM picks a permitted machine that
satisfies it.

Two per-pool settings decide the rest: a **strategy** (balanced, pack, spread, or smallest fit)
for which permitted machine wins, and an **exhaustion policy** (queue, fail, or fallback chain)
for what happens when your provider has nothing to give. Legacy size labels still work and are
translated for you.

See [Compute Pools](/docs/guides/compute-pools/).

### Agent work lands on its own branch

Task workspaces are now checked out on the task's `sam/…` output branch from the moment they're created — cloned from your default branch, then switched. This gives the agent a branch to work on; creating that branch does not publish changes or open a pull request. Ask the agent to commit, push and open a PR when you want to publish.

Since 16 October, SAM no longer stages, commits, pushes or creates pull requests at turn end or task completion ([SAM leaves publishing to the agent](#sam-leaves-publishing-to-the-agent)). Agents publish explicitly; independent sleep snapshots preserve supported workspace files and local commits. Keep repository branch protection rules for agent-directed pushes.

See [Where the work lands](/docs/guides/idea-execution/#where-the-work-lands).

### Codex gets its tools on the Instant runtime

Codex sessions running on the Instant runtime never received SAM's MCP configuration, so they started with no SAM tools at all and couldn't call `get_instructions`, `dispatch_task`, or anything else. They now get it on every runtime. A Codex session that cannot be given a valid MCP token now fails to start with an explicit error instead of quietly launching a tool-less agent.

### Superadmins can ask an agent to diagnose errors

**Admin → Errors** can hand a single error, or a whole filtered window, to an AI agent that reads bounded, redacted evidence and writes an analysis — with the model, turn count, and token usage against a daily budget shown alongside. Useful diagnoses can be saved as draft Ideas so they become tracked work.

Runs are durable: closing the tab doesn't kill one, a **Recent diagnosis runs** card shows status, and failed runs can be retried. Separately, SAM runs this same agent automatically once an hour over recent platform errors and files deduplicated draft Ideas.

Before anything reaches the model, SAM strips user IDs, IP addresses, user-agent strings, and credential-shaped values. See [Reporting Issues → For superadmins](/docs/guides/reporting-issues/#for-superadmins-diagnosing-errors-with-an-agent).

## Earlier changes

### For everyone

| Change                           | What users notice                                                                                                                        | Where to use it                        |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Guided subscription sign-in      | Connect Claude Code or OpenAI Codex to your Claude Max/Pro or ChatGPT subscription with a browser sign-in — no terminal, no token paste. | **Settings → Connections**             |
| More cloud providers             | Bring your own Vultr, DigitalOcean, UpCloud, or Infomaniak account, alongside Hetzner, Scaleway, and Google Cloud.                       | **Settings → Connections**             |
| Claude Fable 5.1                 | Pick Anthropic's Fable 5.1 frontier model (1M-token context) when you configure an agent profile.                                        | Agent profile model picker             |
| Markdown previews in the library | Markdown an agent saves to a project now renders inline instead of downloading as a file.                                                | Project chat & library                 |
| Shared projects & roles          | Invite teammates with a link, approve access requests, and share profiles, skills, and secrets. Approved teammates join as admins.       | Project **Settings → Access**          |
| Credential attribution           | A **Credentials** indicator shows which shared work runs on personal keys versus project credentials.                                    | Project navigation (shared projects)   |
| GitLab repository workspaces     | Connect a GitLab repository, not only GitHub.                                                                                            | New-project setup, repository step     |
| Project Files                    | Inspect a branch's file tree and diff without opening a VM.                                                                              | Project **Files** tab                  |
| Forkable, task-backed chats      | Any chat can be forked, archived, and tracked with task lifecycle behavior.                                                              | Project chat sessions                  |
| Focus Mode sidebars              | Collapse navigation and session sidebars for more room while chatting.                                                                   | Project chat (desktop)                 |
| GitHub event triggers            | GitHub issues, comments, pull requests, and pushes can start SAM work.                                                                   | Project **Automation** page            |
| Generic webhook triggers         | Any external service can start SAM work by sending an authenticated JSON webhook.                                                        | Project **Automation** page            |
| GCP for provisioning             | Connect Google Cloud with Workload Identity Federation or a service-account JSON key to provision VMs.                                   | **Settings → Connections**             |
| Deployment custom domains        | Attach your own subdomain to a deployed app; SAM verifies DNS and activates the route without a full redeploy.                           | Deployment environment **Domains** tab |
| Cleaner injected system context  | SAM-injected bootstrap/context messages are collapsed so the chat reads like user-agent conversation.                                    | Chat timeline                          |

### For self-hosters & admins

| Change                            | What it enables                                                                    | Where to configure it                            |
| --------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------ |
| First-run setup wizard            | Configure platform integrations after deploy instead of pre-seeding secrets.       | `/setup` on a fresh deployment                   |
| Namespaced self-host domains      | Run multiple SAM installations in one Cloudflare zone without hostname collisions. | Self-host deploy config (`RESOURCE_PREFIX`)      |
| Default instant container runtime | New deployments use Cloudflare Containers for instant sessions by default.         | Self-host deploy config (`CF_CONTAINER_ENABLED`) |

### Connect a subscription without a terminal

Connecting Claude Code or OpenAI Codex to a paid subscription used to mean running `claude setup-token` or pasting the contents of `~/.codex/auth.json` — steps that are awkward on mobile and impossible without a local terminal. There's now a **guided sign-in**: choose **Connect with Claude Code** or **Connect with Codex** and open the provider's sign-in page. Codex uses the short code SAM displays; Claude displays a `code#state` value that you paste back into SAM. The panel connects itself once the provider confirms.

The manual token/`auth.json` fields are still there as a fallback, but you no longer need them for the common case. See [Connecting a subscription with guided sign-in](/docs/guides/agents/#connecting-a-subscription-with-guided-sign-in).

### More clouds to bring your own compute

SAM's Bring-Your-Own-Cloud model now spans **seven providers**. Vultr, DigitalOcean, UpCloud, and Infomaniak Public Cloud join the existing Hetzner, Scaleway, and Google Cloud support. Each provider brings its own regions and pricing, so you can put workspaces close to you or on the account you already pay for.

Connect one under **Settings → Connections**: pick a provider, follow the linked console to create a credential, and paste it in. See [Bring Your Own Cloud](/docs/guides/creating-workspaces/#where-your-workspaces-run-bring-your-own-cloud) for the full provider table and [User VM Costs](/docs/guides/self-hosting/#user-vm-costs) for per-provider sizes and example pricing.

SAM resolves compute through project, personal, then platform/installation credentials. If none of those are available for your workspace, use an agent profile set to the **Instant container** runtime — see [Instant Sessions](/docs/guides/instant-sessions/#am-i-on-an-instant-session).

Infrastructure **Compute Pools** now expose the concrete provider-native catalog behind those
credentials. Project, personal, and installation pools can be reconciled from the full provider
catalog, then edited by adding or removing specific instance types and filtering by provider,
location, vCPU, memory, and price. Removed entries stay removed until you add them back, and old
small/medium/large presets are only used as migration hints for older profiles rather than as the
editing catalog.

### Claude Fable 5.1 is available

Anthropic's **Claude Fable 5.1** — a frontier model with a 1M-token context window — is now selectable for Claude Code (and through the SAM AI proxy). Choose it in an [agent profile](/docs/guides/agents/#agent-profiles): the model you set on a profile is the model that runs when you pick that profile for a chat or attach it to a trigger.

### Agent-generated markdown previews in place

When an agent saves a **Markdown** file to a project's library — a written report, a plan, a summary — it now renders inline in the chat and file views instead of downloading as a raw file. This is especially useful for instant-container sessions, where those files previously arrived as undifferentiated `application/octet-stream` downloads. Other agent-generated text files (`.txt`, `.yaml`, `.csv`, and similar) now carry their correct type too, so they download as the right kind of file instead of an opaque blob.

### Projects can be shared with a team

A project is no longer single-player. Any member can create an invite link; recipients open it and **request access**; an owner or admin approves. Members then share the project's agent profiles, skills, environment variables, secrets, and files, and everyone's chat sessions appear in one list with a **my sessions / all sessions** filter.

Two things make shared projects safe to adopt:

- **Roles** — every project has one **owner**; everyone you approve joins as an **admin** with full project control except transferring ownership and deleting the project. Invite only people you trust.
- **Credential attribution** — a **Credentials** indicator in the project navigation shows which shared resources still run on someone's personal keys, with a **Fix** link to attach a project-level credential instead.

See the [Collaboration & Shared Projects](/docs/guides/collaboration/) guide for the full flow, including ownership transfer and member offboarding.

### GitLab repositories can create workspaces

SAM now supports GitLab repository-backed projects alongside GitHub-backed projects. From a user's perspective, this means repository selection and workspace creation are no longer GitHub-only concepts: if the platform admin has configured GitLab OAuth, users can connect a GitLab repository and start agent work against it.

For users, the important behavior is:

- Pick the GitLab repository when creating or configuring a project.
- Start a chat or task as usual.
- SAM passes the GitLab repository metadata through workspace provisioning, instant container sessions, and the VM agent credential helper so the agent can clone and work with the repository.

For self-hosted administrators, GitLab must be configured as a platform integration before users can connect GitLab repositories. See [Self-Hosting Guide](/docs/guides/self-hosting/#platform-integrations-after-deploy).

### Review branches before opening a workspace

The project **Files** tab is now a branch browser and diff viewer. This changes the review loop: you can inspect what an agent changed from the browser, including on mobile, before deciding whether to open a workspace.

Recommended workflow:

1. Open the project.
2. Go to **Files**.
3. Select the agent's output branch.
4. Start in **Changes** to review the diff against the default branch.
5. Switch to **Browse** when you need the full file context.

See [Project Files](/docs/guides/project-files/) for details.

### Chats are task-backed and easier to fork

SAM now treats chat sessions as task-backed work, including conversation-style and instant-container sessions. The practical result is that chat sessions have more consistent lifecycle behavior:

- You can fork from a chat even when it did not start as a traditional task.
- Archive and completion controls apply consistently to the underlying work.
- SAM can preserve session lineage and task status across more paths.

See [Conversation Forking](/docs/guides/chat-features/#conversation-forking).

### The chat surface is less noisy

SAM injects project instructions, policy, and platform context so agents start with the right operating constraints. Those injected messages are now marked as system-origin context and collapsed in the timeline. Users still get the benefit of the context, but the visible conversation is less dominated by platform boilerplate.

If you are debugging an agent session, expand the collapsed system context before assuming the agent did not receive instructions.

### Focus Mode gives chat more room

On desktop, the project chat UI now supports collapsible navigation and session sidebars. Use this when you want to stay in a long agent session, compare file output, or read streaming messages without the surrounding project chrome taking over the screen.

The intended mental model:

- Normal layout is for switching projects, sessions, and settings.
- Focus Mode is for staying with one session.
- Zen-style collapsed sidebars are for maximum reading and prompt-writing space.

### Triggers: schedules, GitHub events, and webhooks

Project triggers now run from three sources: schedules (cron), GitHub events, and authenticated webhooks. A project can start agent work when matching GitHub issues, issue comments, pull requests, or pushes arrive — or when any external service sends an authenticated JSON webhook to SAM. See [Webhook Triggers](/docs/guides/webhook-triggers/) for the webhook source.

For GitHub events specifically, use this from the project **Triggers** page (now **Automation**):

1. Create a trigger.
2. Choose a GitHub event type.
3. Add filters such as labels, branches, ignored actors, command prefixes, or draft-PR handling.
4. Write the prompt template the agent should receive when the event matches.
5. Choose the agent profile, task mode, and concurrency behavior.

Prompt templates can include event fields such as the actor, repository, issue or PR number, title, body, comment, labels, branch, and SHA. Keep the prompt explicit about what the agent should inspect or change; webhook-triggered tasks are only as useful as the context the trigger passes in.

### Self-host setup moved more configuration into the app

Fresh self-hosted deployments can be bootstrapped with only the deployment-critical Cloudflare and Pulumi inputs. After deploy, the `/setup` wizard accepts the one-time setup token and stores platform integration settings in SAM's encrypted database-backed configuration.

This improves the first-run path:

- Deploy the infrastructure.
- Copy the setup token from the Cloudflare dashboard link printed by the workflow.
- Open `/setup`.
- Configure GitHub App, GitHub login OAuth, and Google login OAuth.
- Rotate or update those values later from the superadmin platform configuration UI.

See [Self-Hosting Guide](/docs/guides/self-hosting/#platform-integrations-after-deploy).

### Self-hosted domains are namespaced

SAM self-hosting now derives a Cloudflare resource namespace from the base domain. The goal is to prevent collisions between Worker names, DNS hostnames, storage resources, and VM/deployment routes.

For a single installation, use the generated `RESOURCE_PREFIX` from the setup flow instead of inventing one. If you later run multiple installations in the same Cloudflare account and zone, each installation needs its own explicit namespace so app, API, workspace, port, VM, and deployment hostnames remain distinct.

See [Self-Hosting Guide](/docs/guides/self-hosting/#step-1-choose-your-domain-and-cloudflare-account).

### Deployed apps can use your own domain

When SAM hosts an app deployment, each public route gets a SAM-owned hostname. You can now attach your own subdomain to that route from the deployment environment's **Domains** tab: SAM shows the exact CNAME target, verifies it over DNS-over-HTTPS, and then activates the custom hostname on the running app **without a full redeploy** — verification queues a route-only update and TLS is provisioned automatically.

The Domains tab now shows each domain's live state (waiting for DNS, routing, serving, inactive, deactivating, or recheck-required), and saved domains stay visible even when the environment is stopped, so you don't lose your DNS setup across a stop/start. See [App Deployments → Custom domains](/docs/guides/app-deployments/#custom-domains).

### Instant sessions use Cloudflare Containers by default

New self-hosted deployments default `CF_CONTAINER_ENABLED` to `true`. That means matching instant-session profiles can start on Cloudflare Containers instead of provisioning a full cloud VM first.

What users notice:

- Lightweight conversations can start faster.
- Sessions can sleep and wake while preserving enough state for the agent to continue.
- Long-running or full-devcontainer work still uses VM-backed workspaces when that is the selected profile or runtime path.

If your deployment cannot use Cloudflare Containers, set `CF_CONTAINER_ENABLED=false` in the GitHub Environment before deploying. See [Instant Sessions](/docs/guides/instant-sessions/).
