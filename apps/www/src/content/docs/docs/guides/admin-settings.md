---
title: Admin Settings
description: Change SAM's sign-in providers, SAM Connector limits, background jobs, and the limits for collaboration, workflows, AI models and agent email from the app, without redeploying.
---

A superadmin can change a set of platform settings from **Admin → Settings**, on a phone or a
desktop. A change applies within a minute, with no redeploy. On a self-hosted instance this page
arrived in v2026.10.17. Later groups came with their features: Collaboration in v2026.10.20, Chat
and the Workflows settings (under Operations) in v2026.10.22, AI models in v2026.10.23, Email, linked work, pull request tracking
and workload identity in v2026.10.24, the Connector read limits in v2026.10.26, and the GitHub
trigger queue limits in the first release after v2026.10.26. Security (two-factor limits) arrived
with two-factor authentication.
Before v2026.10.17, sign-in providers and the SAM Connector were set in `/setup` and
**Admin → Integrations**, and the background-job switches only through GitHub Environment variables
and KV. The anonymous-trial switch (`trials.enabled`, once on **Admin → Trials**) was removed with
the trial product in November 2026; a value saved for it earlier is ignored.

## Open the settings

Select **Admin** in the sidebar (only superadmins see it), then **Settings** under **Platform**. The page is
titled **Runtime settings**. An account must be an approved, active superadmin to use it; admins
can't.

On an ordinary self-hosted instance, the first account to sign in while it is the only account
becomes the superadmin, once. That first-sign-in election never runs again, even if that
superadmin is deleted. If no account can open **Admin**, follow
[Recovering when no account can administer the instance](/docs/guides/self-hosting/#recovering-when-no-account-can-administer-the-instance).

Settings are grouped into **OAuth**, **Connector**, **Operations**, **Collaboration**,
**Chat**, **AI models**, **Email**, and **Security**. Type in **Search settings** to filter by name, group, or
description. Each card is named after the setting, split into words (`operations.cronSweepsEnabled`
shows as **operations · cron Sweeps Enabled**), and shows:

- **Source**: where the value in effect comes from (see [Which value wins](#which-value-wins)), and
  whether the setting is **Configured**. **Not configured** means nothing has set it, so the code
  default applies, which for a switch can still read **Enabled**. **Requires confirmation** marks
  the settings that ask before they save.
- A short description of what the setting does.
- The value, as a field, an **Enabled**/**Disabled** choice, or a list with one entry per line.
- **Code default** (SAM's built-in value) and, for numbers, the allowed **Range** (or just a
  **Minimum** when there's no upper limit).

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/admin-settings-mobile.png 2x" />
  <img
    src="/images/docs/admin-settings.png"
    alt="The Runtime settings page under Admin → Settings. On a desktop: a search box, the number of settings, then the OAuth group, where the GitHub sign-in cards say &quot;Source: environment · Configured · Requires confirmation&quot;, the Google ones &quot;Source: database&quot;, client ID fields show their values, and secret fields say &quot;Current secret is never returned&quot;. On a phone: the Connector group, where &quot;connector · enabled&quot; says &quot;Source: default · Not configured&quot; and &quot;connector · write Enabled&quot; is set to Disabled with &quot;Source: database&quot; and an available Reset override button."
  />
</picture>

If an older stored override no longer meets the current bounds or type, its card shows
**Default in effect, stored value invalid**, with the stored text for nonsecret settings.
Security controls that fail closed instead show **Safe fallback in effect**: Connector
access and writes are disabled, registration is allowlisted, redirect hosts are empty,
and the private SAM assistant is disabled. Existing emergency brakes remain effective.
The other settings remain available. Use **Reset override** to remove the invalid row,
or save a valid replacement. Secret values are never displayed.

<!-- Verified implementation: apps/api/src/services/admin-settings-resolution.ts:readAdminSettings
     isolates invalid overrides; resolveAdminSetting retains runtime safety fallbacks. -->

## Change a setting

1. Find the setting and change its value.
2. Select **Save**. A card marked **Requires confirmation** then asks you to confirm in **Confirm
   runtime change**: select **Apply change**. That covers sign-in, the ten Connector settings that
   are also on **Admin → Integrations → Connector**, on/off switches, and the AI-model groups,
   budgets and unpriced-call charge. Other number limits, including the Connector read limits, save
   straight away. **Reset override** always asks.
3. The page says **Settings saved.** The server that saved it uses the new value at once, and the
   rest of SAM within a minute (within 30 seconds for cron sweeps and Durable Object alarms).

OAuth client secrets are write-only: their card says **Current secret is never returned**. To
replace one, type the new value in **Enter replacement secret**; an empty field keeps the current
secret. Enter a client ID and its secret together, and SAM checks them as a pair before saving.

If someone else changed the settings since you opened the page, saving fails with **Settings changed
since you loaded them.** Select **Reload current settings**, check your edits (the page keeps them),
and save again. Any other failure shows **Save could not be confirmed**: reload before you retry,
because the change may already have been saved. The same message appears when SAM refuses a value,
for example a client secret that doesn't belong to its client ID. If the setting still shows its old
value and **Source** after the reload, nothing was saved: check the value and try again.

## Streamed message storage

The **Operations** category includes these chat storage settings:

| Setting                            | Code default | Effect                                                                                                                                                                                                                               |
| ---------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `chat.messageMergingEnabled`       | `false`      | Combine new consecutive assistant text chunks under the first chunk's message ID.                                                                                                                                                    |
| `chat.messageMergeMaxRowBytes`     | `65536`      | Serialized merged-row cap, from 1 KiB to 256 KiB. Also supplies the admission budget for retry state; batches that cannot fit keep individual rows.                                                                                  |
| `chat.messageMergeRecentIds`       | `200`        | Recent reporter IDs retained across credential rotation, from 50 to 2,000; a complete received batch is always retained.                                                                                                             |
| `chat.idleCleanupExtendIntervalMs` | `60000`      | How often agent output extends an idle chat session's cleanup deadline, from 0 to 300,000 ms. Each extension adds this much slack, so idle cleanup never fires early and at most this much late. `0` extends on every message batch. |

Merging requires an updated reporter that sends its durable outbox incarnation. Older reporters,
and requests with a missing or malformed incarnation, keep individual inserts and provide **zero
merge savings** until the runtime is replaced. Both VM and Instant use the same reporter binary.
A new reporter remains compatible with an older Worker: the extra header is ignored and the JSON
body is unchanged.

The row cap applies to newly merged message rows, not oversized individual messages. Retry-state
admission uses the same value as a soft budget: existing replay frontiers are retained when the
budget is lowered, and later descriptor growth can exceed it. It is not a hard cap on the whole
session metadata row.

Managed VM replacement is gradual. Code defaults start lifetime drain at 24 hours
(`NODE_ABSOLUTE_MAX_LIFETIME_MS`), force-sleep a still-running turn after another 30 minutes
(`operations.nodeLifetimeForceSleepAfterMs`), and retain an empty warm node for 30 minutes
(`NODE_WARM_TIMEOUT_MS`). These are defaults, not measured deployment values or a strict rollout
deadline: configured overrides, sweep scheduling and cleanup failures affect completion. Check the
effective settings and actual reporter versions before forecasting fleet savings. Measure the
rollout through successive row-usage windows.

Existing message rows and their comment anchors remain unchanged. Tool, user, system, thinking,
plan and typed-card rows keep their existing storage format. A browser built before merging
existed disables merging only for a chat it has open, until that chat is closed or the tab is
refreshed. Its session-list connection does not affect merging.

To roll back, save `false` for `chat.messageMergingEnabled`. The next batch seals any open merged
row and stores new chunks individually; retry receipts remain available. Previously merged rows
remain readable and commentable. Settings use the normal admin cache refresh interval.

Initial rollout keeps the code default off. Production activation requires explicit acceptance of
the storage contract: very long replies can have different grouped-row splits, raw search can match
words formerly split between chunks. Before indexing, raw fallback uses one hit and snippet per canonical row, so repeated matches in absorbed chunks consolidate. A late timestamped row can appear at a merged reply's
boundary instead of splitting that reply. Text bytes are preserved. The late-timestamp boundary
change preserves the text as one item. Genuine in-order tool calls and the grouping size limit can still split Markdown across items.

## Undo a change

**Reset override** removes the value saved in the app. The setting then goes back to its GitHub
Environment variable or older KV value, if there is one, and only otherwise to the code default. So a
reset doesn't always mean "default": to be sure of the default, save the default value instead.

**Recent changes**, at the bottom of the page, lists which settings were set or reset, by whom (as a
user ID), and when, but never the values. Note a value before you change it if you might want it
back.

:::caution[Don't lock yourself out]
SAM doesn't stop you from resetting or breaking the only sign-in provider your account uses. If
nobody can sign in:

1. Set the `SETUP_FORCE` GitHub Environment variable to `true` and run **Deploy Production**.
2. Every deploy creates a new `SETUP_TOKEN`. In the deploy's log, the **Sync Wrangler Config (API +
   Tail Worker)** step (on a first install, **Re-sync Wrangler Config (add tail_consumers)**) prints
   a Cloudflare dashboard link ("Setup token is available in Cloudflare dashboard
   variables: …"). The log itself masks the token. Copy it from that page, and open `/setup` with it (as in
   [Verification](/docs/guides/self-hosting/#verification)).
3. Enter working sign-in credentials.
4. Once you can sign in again, delete `SETUP_FORCE` and deploy again. While it's set, `/setup`
   stays open.
   :::

## Which value wins

For each setting SAM uses the first of these that exists:

1. A value saved in the app, here or on the older **Admin → Integrations** page, which changes the
   same settings (**Source: database**; Integrations labels it **stored in SAM** and can **Clear** it).
2. The matching Worker variable, set through your GitHub Environment (**Source: environment**).
3. An older KV value: the cron and alarm switches (**Source: kv**).
4. The code default (**Source: default**).

So once a value is saved in the app, changing its GitHub Environment variable does nothing until you
select **Reset override**; and a changed variable only reaches SAM when you redeploy. A variable set
to a value SAM can't use is ignored, and the code default applies (sign-in variables are the
exception: any value in them is used as it is).

One exception: the emergency KV switches for cron sweeps and Durable Object alarms still stop that
work when set to `false` or `disabled`, even over a saved **Enabled**. The card then shows
**Disabled** and **Source: kv** once Cloudflare KV serves the new value, usually within a minute.
Saving **Enabled** on either of those two settings also turns its KV switch back on. That's how you
lift an emergency stop, so don't save it during an incident unless you mean to. If SAM can't
confirm that KV write, the page says the save could not be confirmed: reload and check the card
before you try again.

## The settings

| Group         | Setting                                                                                                                                                                                                                                                               | Code default                                      | What it controls                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Falls back to                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| OAuth         | `integration.github.clientId`, `.clientSecret`                                                                                                                                                                                                                        | —                                                 | Sign in with GitHub                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` (`GH_*` in GitHub)                     |
| OAuth         | `integration.google.clientId`, `.clientSecret`                                                                                                                                                                                                                        | —                                                 | Sign in with Google                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `GOOGLE_LOGIN_CLIENT_ID`, `GOOGLE_LOGIN_CLIENT_SECRET`                            |
| OAuth         | `integration.googleInfrastructure.clientId`, `.clientSecret`                                                                                                                                                                                                          | —                                                 | Google Cloud access for workspaces (not sign-in)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`                                        |
| OAuth         | `integration.gitlab.clientId`, `.clientSecret`, `.host`                                                                                                                                                                                                               | —                                                 | Sign in with GitLab, and which GitLab server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `GITLAB_CLIENT_ID`, `GITLAB_CLIENT_SECRET`, `GITLAB_HOST`                         |
| Connector     | `connector.enabled`, `.writeEnabled`                                                                                                                                                                                                                                  | on, on                                            | Whether AI apps can connect, and whether they can change anything                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `CONNECTOR_ENABLED`, `CONNECTOR_WRITE_ENABLED`                                    |
| Connector     | `connector.clientRegistration`, `.allowedRedirectHosts`                                                                                                                                                                                                               | `open`; `claude.ai`, `chatgpt.com`, `loopback`    | Which apps may register and where sign-in may return to                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `CONNECTOR_CLIENT_REGISTRATION`, `CONNECTOR_ALLOWED_REDIRECT_HOSTS`               |
| Connector     | `connector.accessTokenTtlSeconds`, `.refreshTokenTtlSeconds`                                                                                                                                                                                                          | 3600 (1 hour), 2592000 (30 days)                  | How long a connection's tokens last                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `CONNECTOR_ACCESS_TOKEN_TTL_SECONDS`, `CONNECTOR_REFRESH_TOKEN_TTL_SECONDS`       |
| Connector     | `connector.readRateLimitPerMinute`, `.writeRateLimitPerMinute`                                                                                                                                                                                                        | 120, 30                                           | Reads and writes per person per minute                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `CONNECTOR_READ_RATE_LIMIT_PER_MINUTE`, `CONNECTOR_WRITE_RATE_LIMIT_PER_MINUTE`   |
| Connector     | `connector.maxStartsPerUserPerHour`, `.maxStartsPerUserPerDay`                                                                                                                                                                                                        | 10, 50                                            | How much work one person can start from an AI app                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `CONNECTOR_MAX_STARTS_PER_USER_PER_HOUR`, `CONNECTOR_MAX_STARTS_PER_USER_PER_DAY` |
| Operations    | `operations.cronSweepsEnabled`                                                                                                                                                                                                                                        | on                                                | SAM's scheduled recovery and cleanup jobs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | KV cron switch                                                                    |
| Operations    | `operations.doAlarmsEnabled`                                                                                                                                                                                                                                          | on                                                | Durable Object alarm work (paused alarms run later)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | KV alarm switch                                                                   |
| Operations    | `operations.stalledTaskClassifierEnabled`                                                                                                                                                                                                                             | on                                                | The check that [ends stalled turns](/docs/guides/session-troubleshooting/#sam-ended-a-stalled-turn)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `STALLED_TASK_CLASSIFIER_ENABLED`                                                 |
| Operations    | `operations.samOperatorDisabled`                                                                                                                                                                                                                                      | off                                               | Set to **Enabled**, turns the [SAM assistant](/docs/guides/sam-assistant/) off for everyone, keeping each person's own choice                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | —                                                                                 |
| Operations    | `operations.githubTriggerQueueMaxPendingLimit`, `…TtlSecondsLimit`                                                                                                                                                                                                    | 1,000 events; 2,592,000 seconds (30 days)         | The most a [GitHub trigger](/docs/guides/triggers/#when-a-github-trigger-is-busy) can set for waiting events and how long they wait. Applies when someone creates a trigger or changes its queue settings                                                                                                                                                                                                                                                                                                                                                                                                           | —                                                                                 |
| Operations    | `operations.webhookQueueMaxPending`, `operations.webhookQueueTtlSeconds`, `operations.webhookSignatureToleranceSeconds`                                                                                                                                               | 50 events; 86,400 seconds (24 hours); 300 seconds | How many events a [signed webhook trigger](/docs/guides/webhook-triggers/#waiting-while-the-trigger-is-busy) can hold while its runs are busy, how long one waits before it is dropped, and how far a signed timestamp may differ from SAM's clock. Applies to events received after the change.                                                                                                                                                                                                                                                                                                                    | —                                                                                 |
| Operations    | `operations.mcpTokenExchangeReplayWindowSeconds`                                                                                                                                                                                                                      | 600 seconds (10 minutes), 60–3,600                | How long a VM agent can repeat an MCP token exchange after a restart and get the same replacement token, for example when the first answer was lost. The old token is refused for tool calls throughout.                                                                                                                                                                                                                                                                                                                                                                                                            | —                                                                                 |
| Operations    | `operations.mcpTokenRenewalLeadSeconds`                                                                                                                                                                                                                               | 21,600 seconds (6 hours), 300–86,340              | How long before a SAM MCP token's hard lifetime (24 hours by default) the VM agent may renew it. An agent with the direct configuration picks up the renewed token the next time its session is idle, so the lead is how long a busy session can stay busy without losing SAM tools; one reaching SAM tools through a local address (rented VMs, own Linux machines and Macs) uses it from its next call. Never earlier than the minimum age below. Instant workspaces and own Macs do not renew.                                                                                                                   | —                                                                                 |
| Operations    | `operations.mcpTokenRenewalLimitPerHour`                                                                                                                                                                                                                              | 60, 1–3,600                                       | How many SAM MCP token renewal attempts each workspace may make per hour, counted atomically in D1. Over the limit the route answers 429 and the VM agent retries later.                                                                                                                                                                                                                                                                                                                                                                                                                                            | —                                                                                 |
| Operations    | `operations.mcpTokenRenewalMinAgeSeconds`                                                                                                                                                                                                                             | 300 seconds (5 minutes), 300–43,200               | How old a SAM MCP token must be before the VM agent may renew it, whatever the lead. Each renewal restarts an idle agent that has the direct configuration, so this bounds how often that can happen when the lead is close to the hard lifetime.                                                                                                                                                                                                                                                                                                                                                                   | —                                                                                 |
| Collaboration | `collaboration.*` (below)                                                                                                                                                                                                                                             | see below                                         | Shared chats, comments, and idea updates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | —                                                                                 |
| Collaboration | `instructions.*` ([Agent instructions](#agent-instructions))                                                                                                                                                                                                          | see below                                         | Size budgets for the `get_instructions` payload agents read at session start                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | —                                                                                 |
| Operations    | `nodes.usageWindowMinutes`, `nodes.usageChunkLookbackMinutes`, `nodes.usageMaxHistoryWorkspaces`, `nodes.usageMaxWorkspaces`, `nodes.usageMaxChunksPerWorkspace`                                                                                                      | 60, 60, 150, 500, 48                              | On the [Nodes page](/docs/guides/compute-pools/#what-each-machine-is-using): minutes of CPU and memory history drawn (15–360); how early a history chunk may start and still be read, which must cover the longest chunk a VM agent uploads (15–1,440); most workspaces per person whose history is read (1–500, running first, each machine's newest before any machine's second); most workspaces per person listed (50–2,000, running and most recently changed first); most history chunks read per workspace, newest first (4–500). The page says what each cap left out                                       | —                                                                                 |
| Operations    | `devcontainerCache.enabled`, `devcontainerCache.maxArchiveMb`, `devcontainerCache.urlMinutes`                                                                                                                                                                         | On (single-box: off); 4,096 MB; 15 min            | The [stored devcontainer images](/docs/guides/creating-workspaces/#reusing-a-built-devcontainer) that make a fresh machine start faster: whether they are kept at all, the largest one a machine may store (1–5,000; a larger image is built every time), and how long a download or upload link works before the transfer must start (1–60). SAM's code has this off; the shipped settings turn it on, except on a single-box installation                                                                                                                                                                         | `DEVCONTAINER_CACHE_ENABLED`, for the switch only (shipped as `true`)             |
| Operations    | `appRouteDns.sweepBudgetMs`, `appRouteDns.sweepPageSize`, `appRouteDns.sweepMaxDeletes`, `appRouteDns.failureBackoffSeconds`                                                                                                                                          | 20,000 ms; 500 records; 50 deletions; 3,600 s     | The scheduled sweep that deletes [app-route DNS records left pointing at released servers](/docs/guides/app-deployments/#stop-and-start-lifecycle): its time budget per run (1,000–120,000), records read per request (1–5,000), deletions per run (1–5,000), and how long a record whose delete failed waits before it is retried (60–86,400; it is still reported as a failure meanwhile). Work left over continues on the next run                                                                                                                                                                               | —                                                                                 |
| Operations    | `deploymentNodeExistence.enabled`, `deploymentNodeExistence.checkIntervalSeconds`, `deploymentNodeExistence.confirmIntervalSeconds`, `deploymentNodeExistence.sweepBudgetMs`, `deploymentNodeExistence.maxProbesPerSweep`, `deploymentNodeExistence.requestTimeoutMs` | On; 900 s; 600 s; 20,000 ms; 50 lookups; 5,000 ms | The check that [releases deployment servers deleted at the cloud provider outside SAM](/docs/guides/app-deployments/#stop-and-start-lifecycle): on/off (off when settings cannot be read), how often each running server is checked (300–86,400), the minimum time between the two "not found" answers that release a server (300–86,400; a first answer more than three intervals old starts over), the time budget per run (1,000–120,000), servers looked up per run (1–200), and the timeout of one lookup (500–30,000; a timeout never counts as "not found"). Servers not reached are checked on the next run | —                                                                                 |
| Operations    | `vmWorkspaces.rootlessDocker` ([Workspace Docker on rented machines](#workspace-docker-on-rented-machines))                                                                                                                                                           | Off                                               | Whether new rented workspace machines run workspaces on a Docker daemon owned by an ordinary machine user instead of root. Each machine keeps the choice it was created with                                                                                                                                                                                                                                                                                                                                                                                                                                        | —                                                                                 |
| Chat          | `chat.keptSaveDays`, `chat.keptSavesPerChat`                                                                                                                                                                                                                          | 7 days; 10                                        | How long, and how many, saves SAM keeps for a chat [after a wake could not restore its files](/docs/guides/session-troubleshooting/#get-the-files-back)                                                                                                                                                                                                                                                                                                                                                                                                                                                             | —                                                                                 |
| Chat          | `chat.restartContinuationLimit`, `chat.restartContinuationWindowMinutes`                                                                                                                                                                                              | 3; 60 minutes                                     | How often SAM continues a chat by itself after a [VM agent restart](/docs/reference/vm-agent/#chats-after-an-agent-restart) cut off its work                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | —                                                                                 |
| Chat          | `chat.profileUsageWindowDays`, `chat.profilePinCandidateLimit`                                                                                                                                                                                                        | 30                                                | How far back the new-chat profile picker looks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | —                                                                                 |
| Chat          | `secrets.*`                                                                                                                                                                                                                                                           | see [Chat](#chat) below                           | Agent secret requests: how long they stay open, allowed expiries, the open-request cap, retention and purging                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | —                                                                                 |
| AI models     | `aiModels.*` (below)                                                                                                                                                                                                                                                  | see below                                         | Which AI models agents may call, and the spending limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | —                                                                                 |
| AI models     | `overviewBrief.*` ([Project Overview brief](#project-overview-brief))                                                                                                                                                                                                 | see below                                         | How often the generated brief on each Project Overview is written, and whether it is on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | —                                                                                 |
| Email         | `agentEmail.*` (below)                                                                                                                                                                                                                                                | see below                                         | Limits for agent email (preview)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | —                                                                                 |
| Security      | `security.twoFactorStepUpMaxAgeSeconds`, `security.twoFactorMaxFailedAttempts`, `security.twoFactorLockoutSeconds`                                                                                                                                                    | 600 (60–86,400), 10 (3–100), 900 (60–86,400)      | How long a second-factor check counts as fresh for changes that ask again; wrong codes in a row (across one account's sessions) before verification locks; how long it stays locked. See [Two-factor authentication](/docs/guides/two-factor-authentication/)                                                                                                                                                                                                                                                                                                                                                       | —                                                                                 |

**Operations** also holds the [lifecycle latency budgets](#lifecycle-latency-monitoring), the [sleep snapshot](#sleep-snapshots) size and retention settings, limits for [workflows](#workflows), [linked work](#linked-work), pull
request tracking, the GitHub trigger queue, the Account Map, [workload identity](/docs/guides/workload-identity/)
tokens, the [SAM assistant](/docs/reference/configuration/#private-sam-assistant-runtime-controls),
the [Google Cloud machine catalog](#google-cloud-machine-catalog),
[provider fallback](#provider-fallback), and the redirect hop limit for
[outbound requests to user-chosen URLs](/docs/reference/configuration/#outbound-requests-to-user-chosen-urls)
(`outbound.maxRedirects`).
Every card shows its own description, default, and range, so the tables below cover the limits
you're most likely to change rather than every one.

The Connector's protocol limits (registration rates, request and response sizes, how long an unused
client lasts) are set only by GitHub Environment variables, and the GitHub App itself and the Operations project stay on
their existing pages; see [SAM Connector](/docs/reference/configuration/#sam-connector) and
[Platform integrations after deploy](/docs/guides/self-hosting/#platform-integrations-after-deploy).

## GitHub webhook recovery

Under **Operations**, these settings let a verified GitHub webhook recover from a brief database
failure before SAM acknowledges it. Project events, pull-request state and trigger intake must
finish saving before the response is successful. Invalid signatures and invalid payloads
keep their existing responses.

| Setting                                   | Default | Range   | Purpose                                                                                                    |
| ----------------------------------------- | ------- | ------- | ---------------------------------------------------------------------------------------------------------- |
| `operations.githubWebhookD1Attempts`      | 3       | 1–5     | One initial attempt plus a shared allowance for retries across all intake steps. Set 1 to disable retries. |
| `operations.githubWebhookD1RetryWindowMs` | 2,000   | 1–5,000 | Time after the first transient failure in which another retry may start.                                   |

With normal caching, healthy deliveries add no database round trips: recovery settings share
the secret bootstrap's settings snapshot. Disabling config caches requires a separate settings
snapshot for recovery limits. There is no sleep between attempts. By default,
a delivery can repeat failing steps at most twice; at the maximum setting, four times. Retry
starts stop at the time window, but a database operation already running is allowed to finish.
Recovery resolves its settings alongside the initial secret read. Secret/settings read deadlines
and native transient database failures share the same attempt budget with intake. A deadline
never retries an intake write, whose commit may be unknown.

`handleGitHubWebhook` enforces a nine-second response deadline, below
[GitHub's ten-second limit](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks).
Its legacy config reads use at most five seconds even if another caller has a longer setting.
Unavailable configuration and exhausted transient recovery return **503** with `Retry-After: 1`
and a request ID. Stored error context names the safe step and failure category, without values
or raw exceptions. Signature verification remains required; failed reads never use expired secrets.
Already-started storage calls may finish after the response, but no new intake step or trigger
processing starts after expiry. Delivery IDs and existing persistence fences make redelivery safe.
Use **Redeliver** in the GitHub App webhook log after recovery;
[GitHub does not automatically redeliver failed deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries).

## Collaboration

These limit [shared chats and comments](/docs/guides/collaboration/#work-together-in-a-chat), and how much of a chat [a comment opens in](/docs/guides/collaboration/#read-a-comment-in-its-conversation).

| Setting                                          | Default | Range     | What it limits                                                                                     |
| ------------------------------------------------ | ------- | --------- | -------------------------------------------------------------------------------------------------- |
| `collaboration.sessionAccessMaxGrants`           | 10      | 1–100     | People one chat can be shared with at a time                                                       |
| `collaboration.commentMentionsMax`               | 10      | 1–50      | People one comment or reply can @mention                                                           |
| `collaboration.commentNotificationWindowSeconds` | 600     | 60–86,400 | Seconds during which further comments on one chat send each person no new **Comment** notification |
| `collaboration.commentContextMessages`           | 6       | 1–50      | Messages around a comment, or before an agent question opened from notifications                   |
| `collaboration.commentContextMaxRows`            | 1,000   | 50–5,000  | Stored rows read before and after a commented message for that view                                |

An agent's reply counts as one message however many streamed parts it was stored in. So does a
run of tool calls and their status updates, which the chat shows as one group, so a call is never
shown without its result. The whole commented message is always loaded. The row limit bounds the
read when replies are very long.

Lowering the share limit does not remove anyone's access. It only blocks new shares while a chat is at or above the limit.

## Connector reads

These bound what one [Connector](/docs/guides/sam-connector/) read returns, under the **Connector**
category. Every result must also fit the Connector's response size limit, so long text is cut
where it says so and the app continues from there.

| Setting                            | Default | Range        | What it limits                                                                       |
| ---------------------------------- | ------- | ------------ | ------------------------------------------------------------------------------------ |
| `connector.transcriptPageMessages` | 10      | 1–100        | Whole messages in one chat page when the app does not ask for a number               |
| `connector.transcriptScanRows`     | 4,000   | 250–20,000   | Stored rows one chat read examines; agent replies are stored as many streamed rows   |
| `connector.transcriptMessageChars` | 6,000   | 500–40,000   | Characters of each message in a chat page                                            |
| `connector.transcriptPageChars`    | 24,000  | 2,000–40,000 | Characters in one chat page, one message read, or one channel page                   |
| `connector.searchContextResults`   | 3       | 0–5          | Chat search results that get an excerpt from the whole message (0 turns it off)      |
| `connector.searchExcerptChars`     | 600     | 100–4,000    | Characters in each search excerpt                                                    |
| `connector.teamMaxTasks`           | 40      | 1–100        | Tasks in one team status read, and tasks listed on a channel                         |
| `connector.teamMaxDepth`           | 4       | 1–10         | Levels of subtasks below the starting task in team status                            |
| `connector.teamTextChars`          | 600     | 100–4,000    | Characters of each agent summary, evidence note and question per task in team status |
| `connector.channelHistoryPageSize` | 20      | 1–100        | Channel messages in one page when the app does not ask for a number                  |
| `connector.channelMessageChars`    | 2,000   | 200–4,096    | Characters of each channel message                                                   |
| `connector.usageStaleAfterMinutes` | 60      | 1–10,080     | Minutes after which `sam_usage_get` calls a provider usage reading stale             |

## Chat

| Setting                                 | Default             | Range         | What it controls                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------- | ------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `chat.profileUsageWindowDays`           | 30                  | 1–365         | Days of each person's own new chats used to show their recent profiles first and to suggest hiding profiles they haven't picked. See [Agents](/docs/guides/agents/#choosing-a-profile-for-a-new-chat).                                                                                                                                           |
| `chat.profilePinCandidateLimit`         | 500                 | 50–5,000      | Most agent profiles listed when someone picks which profiles use one of their accounts (**Use in profiles…**). The list says when it was cut. See [Agents](/docs/guides/agents/#using-another-account-for-one-profile).                                                                                                                          |
| `chat.keptSaveDays`                     | 7                   | 1–90          | Days SAM keeps a sleeping chat's save after a wake [could not restore its files](/docs/guides/session-troubleshooting/#get-the-files-back). A change applies to saves kept from then on. A chat that stays asleep longer than `sessionSnapshots.keepDays` (7 by default) can no longer wake to recover them                                      |
| `chat.keptSavesPerChat`                 | 10                  | 1–100         | Most such saves for one chat. At the limit a new one is not kept, so the oldest work is never pushed out. Each save can use up to `sessionSnapshots.saveMaxMb` (1 GiB by default) of storage                                                                                                                                                     |
| `chat.restartContinuationLimit`         | 3                   | 0–20          | Cut-off turns SAM continues by itself after a [VM agent restart](/docs/reference/vm-agent/#chats-after-an-agent-restart), within the window below. The count starts over when the chat finishes a turn normally. Past the limit the next cut-off turn is not continued: the chat says why and waits for a message. `0` never continues by itself |
| `chat.restartContinuationWindowMinutes` | 60                  | 1–1,440       | Minutes in which those cut-off turns are counted                                                                                                                                                                                                                                                                                                 |
| `secrets.requestLifetimeMinutes`        | 1,440               | 5–10,080      | Minutes an agent's [secret request](/docs/guides/secret-execution/#let-the-agent-ask-you-for-a-secret) stays open before it expires and the agent is told                                                                                                                                                                                        |
| `secrets.minTtlSeconds`                 | 60                  | 10–3,600      | Shortest expiry an agent may ask for on a collected secret                                                                                                                                                                                                                                                                                       |
| `secrets.maxTtlSeconds`                 | 2,592,000 (30 days) | 60–31,536,000 | Longest expiry an agent may ask for. A request without an expiry keeps the value until someone deletes it                                                                                                                                                                                                                                        |
| `secrets.maxPendingPerSession`          | 10                  | 1–100         | Most open secret requests one chat may have                                                                                                                                                                                                                                                                                                      |
| `secrets.historyRetentionDays`          | 30                  | 1–365         | Days a finished request's record is kept. Records of values that still exist are kept as their provenance                                                                                                                                                                                                                                        |
| `secrets.sweepBatchSize`                | 50                  | 1–90          | Expired values or old request records one daily purge statement deletes; the purge repeats batches until done or out of time                                                                                                                                                                                                                     |
| `secrets.purgeBudgetSeconds`            | 20                  | 1–120         | Seconds the daily purge may run                                                                                                                                                                                                                                                                                                                  |
| `secrets.expirySweepBatchSize`          | 10                  | 1–25          | Expired or unnotified requests one five-minute sweep handles (each one notifies its agent)                                                                                                                                                                                                                                                       |
| `secrets.notifyRetryMinutes`            | 60                  | 15–1,440      | Minutes during which the sweep retries telling an agent about its request's outcome if the first notice could not be queued                                                                                                                                                                                                                      |

## Inbox

Listed under **Chat**. Bounds for the [inbox](/docs/reference/api/#inbox) list and for the inbox
items agents file (`packages/operations/src/inbox-settings-definition.ts`).

| Setting                            | Default | Range      | What it limits                                                                                                          |
| ---------------------------------- | ------- | ---------- | ----------------------------------------------------------------------------------------------------------------------- |
| `inbox.listPageSize`               | 25      | 1–200      | Items one list page returns when the app does not ask for a number                                                      |
| `inbox.listPageMax`                | 100     | 1–200      | Most items one list page returns                                                                                        |
| `inbox.titleMaxChars`              | 200     | 40–1,000   | Characters of an item title; longer titles are refused when the item is filed                                           |
| `inbox.bodyMaxChars`               | 4,000   | 200–20,000 | Characters of an item body (the agent's reason)                                                                         |
| `inbox.linksMax`                   | 20      | 0–100      | Links one item, or one agent response, may carry                                                                        |
| `inbox.openItemsPerChat`           | 20      | 1–500      | Open items one chat may have at once; filing past it is refused                                                         |
| `inbox.answerMaxChars`             | 4,000   | 100–20,000 | Characters of a typed answer or comment                                                                                 |
| `inbox.similarMatchesMax`          | 3       | 0–20       | Similar open items an agent is shown when it files an ask, review or result; 0 turns it off                             |
| `inbox.similarScanMax`             | 50      | 1–500      | Newest open items of the project compared when an agent files (rows read per filing)                                    |
| `inbox.noticeRetryMinutes`         | 60      | 5–1,440    | Minutes the sweep retries telling an agent its item was answered, done or expired                                       |
| `inbox.automationFailureThreshold` | 2       | 1–20       | Failed runs in a row that file an inbox error item for an automation's owner                                            |
| `inbox.errorSweepBatchSize`        | 10      | 1–50       | Error items one five-minute sweep files at most (failed tasks, automations, lost answers)                               |
| `inbox.errorLookbackMinutes`       | 30      | 5–1,440    | How far back that sweep looks for failures with no error item yet                                                       |
| `inbox.sweepBatchSize`             | 10      | 1–50       | Items each step of the five-minute sweep handles (reminders, expiries, notice retries)                                  |
| `inbox.openTasksPerChat`           | 20      | 1–200      | Open human tasks one chat may have assigned; assigning past it is refused                                               |
| `inbox.taskStepsMax`               | 20      | 1–50       | Steps one human task may list                                                                                           |
| `inbox.watchersPerItemMax`         | 10      | 1–50       | Chats that may watch one task (the one that assigned it plus chats that attached)                                       |
| `inbox.taskActivityMax`            | 100     | 10–500     | Lifecycle rows a task view returns, newest kept; the view says when older ones exist                                    |
| `inbox.archiveCheckinHoldHours`    | 168     | 1–2,160    | Hours SAM's automatic check-ins stay off a chat after its question is archived, unless someone writes in the chat first |
| `inbox.closedTaskWatchHours`       | 168     | 1–2,160    | Hours a finished, archived or cancelled task still wakes the chats watching it                                          |
| `inbox.conversationUpdatesMax`     | 100     | 10–500     | The newest update notes one read of an item returns; older ones are read a page at a time                               |
| `inbox.itemFilesMax`               | 100     | 10–500     | Files listed and counted for one item, and newest responses with links read for them; past either, a minimum is shown   |
| `inbox.updateNoteMaxChars`         | 300     | 40–2,000   | Characters of the short line an agent may add to an update note                                                         |

A question an agent asks with `request_human_input` is an inbox item, and these settings set its
schedule (`apps/api/src/services/inbox/sweep.ts`, every five minutes):

| Setting                                 | Default | Range   | What it controls                                                                     |
| --------------------------------------- | ------- | ------- | ------------------------------------------------------------------------------------ |
| `inbox.questionTimeoutMinutes`          | 120     | 1–1,440 | Minutes a question stays open once its notification reached you; then the task stops |
| `inbox.questionFirstReminderPercent`    | 25      | 0–99    | Point in that window (percent) where the push is sent again; 0 turns it off          |
| `inbox.questionSecondReminderPercent`   | 75      | 0–99    | Point in that window (percent) where the push is sent a last time; 0 turns it off    |
| `inbox.questionUndeliveredGraceMinutes` | 120     | 1–1,440 | Extra minutes, with the push resent, when no device confirmed the notification       |
| `inbox.questionMaxWaitMinutes`          | 1,440   | 1–4,320 | Most minutes a question stays open even when its notification never arrived          |

A changed setting applies to questions asked afterwards; an open question keeps the deadline it was
given, and its reminders follow the current percentages.

## Run receipt

Listed under **Chat**. Bounds for the [run receipt](/docs/reference/api/#get-apiprojectsprojectidtaskstaskidreceipt)
(`packages/operations/src/insights-receipt-settings-definition.ts`).

| Setting                                  | Default | Range       | What it limits                                                                           |
| ---------------------------------------- | ------- | ----------- | ---------------------------------------------------------------------------------------- |
| `insights.receiptMessageScanMaxRows`     | 10,000  | 100–100,000 | Chat messages one receipt reads to count tool calls; a longer run shows a floor          |
| `insights.receiptWaitingMaxQuestions`    | 200     | 10–2,000    | Agent questions one receipt reads to measure time waiting on a person                    |
| `insights.receiptComparisonRuns`         | 50      | 3–500       | Recent runs of the same skill or profile read to find the usual durations                |
| `insights.receiptComparisonWindowDays`   | 30      | 1–365       | Days back the receipt looks for runs to compare with                                     |
| `insights.receiptComparisonMinRuns`      | 3       | 1–50        | Fewest comparable runs before a duration is called slower than usual                     |
| `insights.receiptSlowFactorPercent`      | 150     | 101–1,000   | Percentage of the usual duration at which a phase is listed as slow                      |
| `insights.receiptSlowMinSeconds`         | 60      | 0–3,600     | Phases shorter than this are never listed as slowing a run down                          |
| `insights.receiptMemoryNearLimitPercent` | 90      | 50–100      | Peak memory at or above this share of the requested memory is listed as a slowdown       |
| `insights.receiptTokenRowsMax`           | 64      | 8–1,000     | Token-usage rows (model × account × agent restart) one receipt reads; more shows a floor |

## Insights page

Listed under **Operations**. Bounds for the project [Insights](/docs/guides/insights/) Flow, Agent
setups, Accounts and People tabs (`packages/operations/src/insights-page-settings.ts`).

| Setting                                  | Default | Range      | What it limits                                                                                                                                    |
| ---------------------------------------- | ------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `insights.flowIdeaSampleCap`             | 100     | 10–500     | Ideas, newest-updated first, examined for "idea to merged"; the page says when the cap cut it short                                               |
| `insights.flowWaitingIdeasLimit`         | 5       | 1–20       | Ideas shown under "Ideas waiting longest"                                                                                                         |
| `insights.flowFlakyChecksLimit`          | 5       | 1–20       | Checks shown under "Flaky checks"                                                                                                                 |
| `insights.flowReworkWindowDays`          | 7       | 1–30       | Days after a merge in which another pull request on the same branch or idea counts as rework                                                      |
| `insights.accountsStallScanCap`          | 500     | 50–5,000   | Usage-limit waits and exhausted limit windows, newest first, examined for "Stalled on a limit"; the page says when the cap cut it short           |
| `insights.accountsEpisodesListed`        | 10      | 1–50       | Limit stalls listed under "Stalled on a limit"                                                                                                    |
| `insights.accountsUsageRowCap`           | 500     | 50–5,000   | Measured token usage rows (one per account and model), largest first, read for Accounts tokens and spend; the page says when the cap cut it short |
| `insights.setupsRunScanCap`              | 2,000   | 100–10,000 | Runs, newest first, examined on Agent setups; the page says when the cap cut the range short                                                      |
| `insights.setupsSuggestionMinRuns`       | 10      | 3–200      | Finished runs each compared setup needs before Agent setups suggests a skill change                                                               |
| `insights.setupsSuggestionMinGapPercent` | 20      | 5–80       | Points by which a profile must beat the one it is compared with to be suggested as a skill default                                                |
| `insights.setupsMemoryHeadroomPercent`   | 25      | 0–200      | Headroom added to the 90th-percentile peak memory when suggesting a memory request                                                                |
| `insights.peopleWaitingItemsListed`      | 10      | 1–50       | Open items listed per person under "Waiting on" (each person still shows how many are open)                                                       |
| `insights.peopleReviewScanCap`           | 2,000   | 100–20,000 | Review requests in the range, newest first, examined for "Review pickup"; the page says when the cap cut it short                                 |

## Insights for agents

Listed under **Operations**. The per-chat rate limit of the sam-mcp `project_insights` tool
(`packages/operations/src/insights-agent-settings.ts`, enforced by
`apps/api/src/routes/mcp/project-insights-tool.ts` on the `McpRateCounter` Durable Object).

| Setting                            | Default | Range     | What it limits                                                         |
| ---------------------------------- | ------- | --------- | ---------------------------------------------------------------------- |
| `insights.agentToolCallsPerWindow` | 30      | 1–1,000   | Calls one agent chat may make to `project_insights` per window         |
| `insights.agentToolWindowSeconds`  | 600     | 10–86,400 | Length of that window in seconds; later calls wait for the next window |

## Node provisioning

This **Operations** setting bounds one durable node-provisioning attempt
(`resolveNodeProvisioningAttemptDeadlineMs()`, armed by `NodeLifecycleProvisioning.run()`). It cuts
the work before the provider create starts and the node's DNS record afterwards. A create that has
started is never cut or repeated: if it outlives the attempt, the next attempt (after
`NODE_PROVISIONING_RETRY_INTERVAL_MS`, 30 seconds by default) adopts the VM by its labels.

| Setting                                        | Default | Range         | What it controls                                                                                                                                                   |
| ---------------------------------------------- | ------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `operations.nodeProvisioningAttemptDeadlineMs` | 60,000  | 5,000–180,000 | Milliseconds one attempt may run before it is cut and resumed. A Google Cloud create takes 9–12 seconds and a Hetzner create 1–2. 5,000 restores the old behaviour |

## Workspace Docker on rented machines

This **Operations** setting chooses which Docker daemon a rented workspace machine runs
workspaces on. It is off by default. [What it changes, and what it does not yet change](/docs/architecture/security/#workspace-docker-on-rented-machines).

| Setting                       | Default | Range   | What it controls                                                                                                                                                                                                                                         |
| ----------------------------- | ------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vmWorkspaces.rootlessDocker` | off     | on, off | Whether new rented workspace machines run workspaces on a Docker daemon owned by an ordinary machine user instead of root. Each machine keeps the choice it was created with. Reads as off while settings are unavailable, so new machines then use root |

- **Per machine, at creation.** `resolveNewNodeDockerMode()` (`apps/api/src/services/node-docker-mode.ts`)
  reads the setting when a machine is created and stores the result in `nodes.docker_mode`.
  Turning the setting on or off changes only machines created afterwards. Own machines, Instant
  and deployment machines ignore it.
- **Checked before every placement.** The machine's agent reports the daemon it actually runs, and
  any step that failed, on `/ready` and every heartbeat (`docker_mode_applied`,
  `docker_mode_problem`). Task placement, manual workspace creation and agent session creation
  place nothing on a machine whose report names a problem or differs from what it was created
  with, or on a machine created for the Docker user's daemon that has not reported yet, and say why
  (`nodeDockerModeRefusal()`). A machine that cannot block its Docker
  user from the cloud metadata service, or whose Docker daemon misses three checks in a row (`SAM_ROOTLESS_DAEMON_CHECK_FAILURES`), reports that and
  takes no new workspaces.
- **Repository setup runs as the Docker user, no longer as root.** On these machines the
  devcontainer CLI, and with it a repository's `initializeCommand`, runs on the machine as the
  Docker user (`devcontainerCLI` in `packages/vm-agent/internal/bootstrap/devcontainer_user.go`).
  This is a behaviour change for repositories whose `initializeCommand` needs root, for example to
  install packages on the machine or write to root-owned paths: it fails there, and so does anything
  that relied on a root `initializeCommand` to set up the machine. The CLI also gets only the
  environment the agent builds for it (`devcontainerUserEnv`), so `${localEnv:...}` sees the Docker
  user's variables, not the agent's. Fresh host checkouts belong to the same Docker user, so setup
  can generate files there and run Git. Clone, branch selection, submodules, SAM remote setup and
  history downloads all run as that account, including after a restart (`hostGitCommand` in
  `packages/vm-agent/internal/bootstrap/host_git.go`). The CLI can also create or update a Features
  lockfile beside a configuration directory that account owns (`devcontainerLockfileArgs`).
  Older completed root-owned checkouts keep their permissions and edits: setup still cannot write
  there, and host Git does not fall back to root. Start a fresh workspace for the writable setup
  behavior; preserve any unpushed work first. The boot log and failed build error explain both cases.
  A build or Compose file naming a root-only host file still fails.
- **Existing machines are not converted.** Remove them, or let them retire, to move a pool over.
- **Not yet checked across a machine reboot.** Whether a switch-on machine comes back from a reboot
  with its Docker user's daemon, its metadata block and its workspaces has not been shown. Passing
  that check is a condition for turning the setting on by default
  (`tasks/backlog/2026-12-29-rootless-docker-default-on-preconditions.md`).

## Task runner placement

A chat start runs in a task runner object, which Cloudflare creates near the request that first
reaches it and never moves. The runner makes about 60 serial database round trips per start, all
to the D1 primary, so a runner far from the primary pays that distance on every one. These
**Operations** settings choose where new runners are created and measure the result
(`resolveTaskRunnerPlacement()` in `apps/api/src/services/task-runner-placement.ts`,
`recordTaskRunnerPlacementProbe()` in `apps/api/src/durable-objects/task-runner/placement-probe.ts`).
`taskRunner.locationHint` applies only to runners created after the change, because a wake
reuses its task's runner. The measurement settings apply to every later start and wake.

| Setting                                | Default | Range                              | What it controls                                                                                                                                                                                                                       |
| -------------------------------------- | ------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `taskRunner.locationHint`              | auto    | auto, none, or a Cloudflare region | `auto` creates runners in the region D1 reports for its primary. `none` lets Cloudflare place them near the caller. A region (`wnam`, `enam`, `weur`, …) pins them there. If the primary's region cannot be read, `auto` gives no hint |
| `taskRunner.primaryRegionCacheMinutes` | 60      | 1–1440                             | Minutes one Worker isolate keeps the primary's region before asking D1 again. A failed lookup is not kept                                                                                                                              |
| `taskRunner.placementProbeSamples`     | 3       | 0–10                               | Trivial database round trips each new or woken runner times in the background. The median is stored as lifecycle timing `runner_placement` / `d1_round_trip`. 0 turns the probe off                                                    |
| `taskRunner.placementProbeTimeoutMs`   | 2,000   | 100–30,000                         | Milliseconds a start waits for the primary's region before giving no hint, and the measurement waits to learn which Cloudflare location the runner runs in                                                                             |

## People's own machines

These **Operations** settings control whether people can add a Linux machine or a Mac they already have to a compute pool (`apps/api/src/services/machine-enrollment.ts`). [What such a machine can and cannot reach](/docs/architecture/security/#machines-people-add-themselves).

| Setting                             | Default | Range     | What it controls                                                                                                                                                                                                                                     |
| ----------------------------------- | ------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machines.registrationEnabled`      | on      | on, off   | Whether new machines can join. Machines that already joined keep working when it is off                                                                                                                                                              |
| `machines.maxPerUser`               | 5       | 1–100     | Machines one person can have at a time. Each uses one tunnel and one DNS record in the installation's Cloudflare account                                                                                                                             |
| `machines.joinCodeMinutes`          | 15      | 1–1440    | Minutes a one-time join code, or the code for a machine's lock, stays valid                                                                                                                                                                          |
| `machines.joinAttemptsPerMinute`    | 20      | 1–10,000  | Attempts to use a join code, per minute and internet address. Also how many codes, and how many updates of a tool or new passkeys for a lock, one person can send per minute                                                                         |
| `machines.keyRequestsPerMinute`     | 300     | 1–100,000 | Access renewals, per minute and internet address. Every machine asks about every two minutes, and every three seconds while `machine lock` waits for a passkey                                                                                       |
| `machines.keepFilesDays`            | 7       | 1–365     | Days a machine keeps the files of a sleeping chat. Never longer than SAM keeps its backup (`sessionSnapshots.keepDays`)                                                                                                                              |
| `machines.updateWaitMinutes`        | 5       | 0–15      | Minutes a chat waits for a machine that still updates itself after an update of SAM, when its pool has nothing else for it. 0 refuses the chat at once                                                                                               |
| `machines.toolUpdatesEnabled`       | on      | on, off   | Whether people can update a tool, such as Docker, on their own machine from its page, or turn Docker on and off on a Mac. When it is off, no machine picks up a request, and the page takes no new passkey for a lock. One sent before still arrives |
| `machines.toolUpdateProofSeconds`   | 120     | 30–600    | How long ago, in seconds, a person may have used their second factor to confirm such an update                                                                                                                                                       |
| `machines.toolUpdateRequestMinutes` | 10      | 3–60      | Minutes a machine has to pick up an update. Later, it does not run                                                                                                                                                                                   |
| `machines.toolUpdateFactorHours`    | 24      | 24–168    | Hours without such updates after a person changed their two-factor authentication or recovery codes, so that they can react if it was someone else                                                                                                   |
| `machines.toolUpdateLostMinutes`    | 120     | 60–1440   | Minutes after which an update that a machine began and never reported on counts as lost, so that the person can ask for another one                                                                                                                  |

## Eviction recovery

These **Operations** settings bound automatic retries after an eviction wake fails to start. Retries preserve the snapshot and source ownership checks.

| Setting                                     | Default | Range        | What it controls                                                                                                                    |
| ------------------------------------------- | ------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `operations.evictionRecoveryRetryBatchSize` | 5       | 1–100        | Failed eviction wakes selected per cron sweep                                                                                       |
| `operations.evictionRecoveryRetryWallMs`    | 10,000  | 1–30,000     | Milliseconds before starting another retry; an in-flight durable wake may finish afterward                                          |
| `operations.evictionRecoveryRetryDelayMs`   | 60,000  | 1–86,400,000 | Minimum interval after failure or preclaim deferral; deferrals rotate fairly without resetting the failure anchor or attempt budget |

## Compute pool refresh

These **Operations** settings bound catalog refresh work and recovery. A pool keeps using its last
validated, published catalog while a replacement is prepared. Each source's validated replacement
is published together; a new pool stays pending until its first validated publication. A successful,
explicitly validated bundled catalog can publish known offerings without a complete live inventory;
failed fallbacks and partial API catalogs remain private. Only a complete provider inventory can
mark missing machines unavailable. Retaining the catalog never overrides disabled accounts,
machines you remove or current permissions. See
[Compute pools](/docs/guides/compute-pools/#how-refresh-treats-your-choices).

| Setting                                           | Default    | Range              | What it controls                                                                                            |
| ------------------------------------------------- | ---------- | ------------------ | ----------------------------------------------------------------------------------------------------------- |
| `operations.capacityPoolPublishBudgetMs`          | 20,000     | 0–120,000          | Milliseconds per source per pass for publishing a changed catalog; 0 writes one batch (200 rows by default) |
| `operations.capacityPoolRefreshPassBudgetMs`      | 20,000     | 1–120,000          | Shared milliseconds per pass across sources and scopes; SAM stops starting more work when this is spent     |
| `operations.capacityPoolRefreshRetryBaseMs`       | 15,000     | 1–300,000          | Initial eligibility delay after incomplete publication                                                      |
| `operations.capacityPoolRefreshRetryMaxMs`        | 300,000    | 1–900,000          | Maximum eligibility backoff; its effective value is at least the base delay                                 |
| `operations.capacityPoolRefreshDeadlineMs`        | 7,200,000  | 1–86,400,000       | Recovery budget from the first claim, excluding queue time (2 hours by default)                             |
| `operations.capacityPoolRefreshLeaseMs`           | 180,000    | 1–900,000          | Milliseconds before a crashed claim can be retried; its effective value is at least the shared pass budget  |
| `operations.capacityPoolRefreshFailureCooldownMs` | 21,600,000 | 60,000–604,800,000 | Milliseconds before daily discovery may revive an exhausted refresh (6 hours by default)                    |

A dedicated continuation check runs every minute and picks up eligible saved work independently
of the daily discovery gate. A 15-second eligibility delay therefore does not promise a retry
within 15 seconds. Repeated failures back off up to five minutes before the next eligible tick. Saved progress survives process restarts and missed notifications; a crashed
claim must also wait for its lease to expire. An in-flight operation can finish after a pass's
time budget. Provider requests share the remaining deadline and attempt to abort on timeout;
D1 batches already underway must finish. The pass budget also stops SAM starting more work.

The recovery deadline starts with the first claim; time waiting in the discovery queue does not
spend it. If that budget is exhausted, the pool summary and Admin Errors show an actionable error,
operators receive a notification, and SAM retains the last committed catalog. Daily discovery can
start another episode after the failure cooldown; it does not restart the failed episode every
minute. Check the compute account and select **Refresh** in Infrastructure settings to retry sooner. Increasing the deadline setting applies to
future attempts; it does not extend a deadline already saved for an unfinished attempt. Larger
catalogs, more accounts and slower provider or database responses can exhaust the budget; the
deadline is a recovery limit, not a completion guarantee.

## Dead wake claims

A sleeping VM chat is woken by a task that holds the chat's wake claim until the wake finishes or
fails. If that task stops partway, or something else cancels it, the claim can outlive the wake. The
chat then keeps showing a wake that never finishes, and new messages can be refused. A scheduled
sweep ends such claims once the claim is older than the wake lease
(`SESSION_SNAPSHOT_RECOVERY_CLAIM_LEASE_MS`, default 10 minutes) and its task is no longer waking and
has not changed for that long. The chat then shows the wake as failed and the saved conversation is
kept. The next message wakes it again while the snapshot is unexpired and the wake budget allows: the
budget recovers from the recorded failure after `SESSION_SNAPSHOT_RECOVERY_ATTEMPT_DECAY_MS` (15
minutes by default), and only when the ended task proves the attempt finished. A wake whose task is
missing keeps its attempt counted. The sweep never touches a wake whose task is still
queued, delegated, in progress or awaiting follow-up.

| Setting                                 | Default | Range | What it controls                      |
| --------------------------------------- | ------- | ----- | ------------------------------------- |
| `operations.deadWakeReconcileBatchSize` | 10      | 1–50  | Dead wake claims ended per cron sweep |

## Node lifetime

A VM that SAM created for tasks starts retiring when it is 24 hours old
(`NODE_ABSOLUTE_MAX_LIFETIME_MS`). From then on, every session on it sleeps as soon as its agent's
turn ends, and SAM removes the VM once its sessions have slept.
`operations.nodeLifetimeForceSleepAfterMs` sets how long SAM waits for a turn that is still running
before it stops the agent and sleeps the session anyway. The default is 1,800,000 milliseconds
(30 minutes); admins can set a whole number from 1 to 86,400,000 milliseconds. The chat keeps its
transcript and checkpoint, and the next message wakes it on another machine.

So that new work does not start on a VM that is about to be retired, a VM takes no new
workspaces in the last part of its lifetime. `operations.nodeLifetimeAdmissionCutoffPercent` sets
that part as a percent of the lifetime. The default is 10 (no new workspaces after 21.6 hours);
admins can set a whole number from 0 to 99, and 0 turns the cutoff off. SAM starts the new work on
another VM, creating one if it needs to. Restarting a stopped workspace on its own VM is still
allowed. VMs you added yourself, and VMs no task created, have no lifetime limit and no cutoff.

## Sleep snapshots

When a chat sleeps, SAM compresses the files outside the repository before saving them. The saved
copy is limited by `sessionSnapshots.saveMaxMb`: the megabytes one save can take for everything
together (the agent's session state, the files outside the repository and the unpublished
repository work). The default is 1,024 (1 GiB); admins can set a whole number from 256 to 2,048. A
change applies from the next save: a save that is being made when you change it keeps the limit it
started with (`resolveSessionSnapshotCaptureBudgetBytes`), and a save made under a larger limit
still wakes. A self-hosted
box without its own store key can upload at most 1 GiB at a time. Its limit never goes above 1,024,
whatever you set.

`sessionSnapshots.keepDays` sets how many days a sleeping chat stays wakeable before its save is
deleted and the chat ends as Expired. The default is 7; admins can set a whole number from 1 to 365. A change applies to chats that go to sleep from then on; a chat that is already asleep keeps
the date it got. Until an admin saves a value, the older variables `SESSION_SNAPSHOT_TOTAL_BUDGET_BYTES`
and `SESSION_SNAPSHOT_TTL_DAYS` still apply where they are set
(`resolveSessionSnapshotLimits` in `apps/api/src/services/session-snapshot-limits.ts`). Until you
save a value, each card shows the variable that applies (**Source: environment**), also when it is
outside the range you could save. The size variable is in bytes and the card shows it in megabytes,
rounded down (`legacyEnvironmentValue` in
`apps/api/src/services/admin-settings-session-snapshot-definitions.ts`).

`sessionSnapshots.uncompressedMaxMb` limits how many megabytes of those files one save can hold
before compression, which is also the most a wake writes back to disk. The default is 2,048; admins can set a whole number from
256 to 16,384. Optional files past the limit are left out, and the agent is told
([What gets restored](/docs/guides/instant-sessions/#what-gets-restored)). A change applies from the
next sleep.

When a new repository file, a file in `~/keep` or an attached file does not fit, SAM asks the agent
once what to keep before an automatic sleep. `sessionSnapshots.askAgentMinutes` sets how long it
waits for an agent that does not respond. The default is 5; admins can set a whole number from 0 to
60, and 0 never asks. The machine keeps running while SAM waits, and an agent that responds uses a
turn.

`sessionSnapshots.objectCleanupMaxRetryDelayMs` caps the age-based backoff for retries to delete a
finished chat's expired save objects. The default is `86400000` milliseconds (one day); admins
can set a whole number from `600000` to `604800000` (ten minutes to seven days).
`purgeSnapshotObjectIntents()` (`apps/api/src/scheduled/session-snapshot-purge-objects.ts`)
uses `max(sleep claim lease, min(intent age, cap))`: new intents retry after the default
ten-minute lease, and persistent failures back off roughly doubling until they reach the cap.
Missing or unreadable age uses the cap. The sleep claim lease remains the retry floor even
when it exceeds the cap; cron scheduling and queued work can add further delay. Keys stay
durably queued for automatic retry; permanent D1/R2 failures have no finite completion guarantee.

## Ended Instant chats

When an Instant chat ends, SAM destroys its container and then unloads the Cloudflare object that
belongs to it (`unloadAfterDestroy` in `apps/api/src/durable-objects/vm-agent-container.ts`). While
that object is loaded, Cloudflare can give it an empty machine, which holds one of your container
slots. `operations.instantUnloadDelayMs` sets how many milliseconds SAM waits between the two, so that
the answer to the stop arrives first. The default is 1,000; admins can set a whole number from 500 to
3,000. SAM never unloads the object before the end of the chat is stored, whatever you set. If the
setting cannot be read within the default time, the default applies.

## Archiving ended chats

Each project keeps its chats in one store with a hard size limit. A scheduled sweep moves ended
chats out of that store into archive storage, where they stay readable and searchable. Moving a
chat costs billed Cloudflare Durable Object row writes on both sides, and the only thing it buys is
room in the project's store, so the sweep leaves a project alone until its store is filling up.

`operations.projectDataArchiveMinStorageUsagePercent` sets how full a project's store must be, as a
percent of its limit, before the sweep archives that project's ended chats. The default is 50;
admins can set a whole number from 0 to 100, and 0 archives every project regardless of size. The
sweep reads the size from the store's periodic storage measurement (hourly by default,
`PROJECT_DATA_STORAGE_MEASURE_INTERVAL_MS`). A project that has never been
measured, or whose last measurement is older than
`operations.projectDataArchiveStorageTelemetryMaxAgeHours` (default 24 hours, 1 to 720), is archived
as if it were full, because an old reading cannot show that the store has room. The sweep does not
look at whether measurement is switched on, only at the stored reading and its age. So if storage
measurement is turned off (`PROJECT_DATA_STORAGE_TELEMETRY_ENABLED=false`), a reading taken before
that still holds its project back until it passes the max age; after that no project has a usable
reading, every project is archived, and this setting has no effect. Chats already being
moved always finish, and an archive run a superadmin starts for one named project through the
admin archive route is not held back by this setting.

## Stale agent turns

An agent's turn can stop producing anything without ending: the VM keeps reporting the turn as
running, so the session could not sleep and its VM stayed up (production, 2026-11-04: one turn ran
almost ten hours with no output). `operations.sessionStaleTurnNoWorkMinutes` bounds this for
sessions whose task is still running. When an open turn has persisted no message and made no
background-work progress for that many minutes, it no longer keeps the session awake, and the
session sleeps like an idle one. Periodic "still prompting" reports and the VM confirming the turn
is open do not count as work. Background work the agent started (a Claude background task, a Codex
or OpenCode tool call) still holds the session through its own lease. The default is 30 minutes;
admins can set a whole number from 0 to 10,080, and 0 turns the bound off. Automatic sleep also
waits out the idle interval (`SESSION_SLEEP_AFTER_MS`) when it is longer. The conversation keeps its
transcript and snapshot, and the next message wakes it.

While a session's sleep is in progress, SAM holds queued durable messages for it instead of
delivering them to the agent. A required sleep ends the agent's turn and the VM restarts the agent
idle; a message delivered then would start a new turn and abort the sleep. Held messages are
delivered when the sleep finishes (waking the session) or fails.

## Blocked VM cleanup

`operations.nodeCleanupBlockedRetirementMs` controls how long automatic cleanup may remain blocked before SAM retires a stopped workspace VM. The default is 1,800,000 milliseconds (30 minutes); admins can set a whole number from 1 to 86,400,000 milliseconds.

SAM first attempts to preserve existing recovery sources. At the deadline, it retires eligible VMs and records any workspace disk that could not be verified as preserved. Saved backup objects and conversation transcripts remain. Affected conversations show a failure instead of offering an unusable disk restore.

Two related settings control warning and alert frequency: `operations.nodeCleanupRefusalWarnAfterMs` defaults to 300,000 milliseconds (five minutes), and `operations.nodeCleanupOwnershipAlertIntervalMs` defaults to 86,400,000 milliseconds (one day).

Active workspaces and provider ownership checks remain protected. When SAM can't retire a blocked VM at the deadline (often, but not always, because it can't prove who owns the server), it keeps the VM and records an error in **Admin → Errors**, at most once per node per `operations.nodeCleanupOwnershipAlertIntervalMs` (one day by default): **VM may still exist at provider: _provider_ _server id_; cleanup requires ownership/operator resolution**. Before deleting anything, open the node and read its **Cleanup blocked since…** reasons. Delete the server in that provider's console only when the reason is `provenance` (or `strict_provider_ownership_or_deletion_failure`) and you have checked that it belongs to your installation and runs nothing you need. If the reasons include `active_workspace` or `warm_placement_claim`, or the node hosts app deployments, resolve that first instead. Once the server is gone, the node's owner can remove the node with **I already deleted this server** on its page, after selecting **Delete Node** first if the node shows **Stopped**; see [SAM can't delete a node](/docs/guides/session-troubleshooting/#sam-cant-delete-a-node). That button refuses nodes on the installation's own cloud account; a superadmin removes those from **Admin → Infrastructure → Stuck nodes** instead (below).

### Stuck nodes on SAM's capacity

**Admin → Infrastructure → Stuck nodes** lists managed VM nodes on the installation's own cloud
credential that are `destroying` with a recorded teardown refusal (`listStrandedPlatformNodes()`
in `apps/api/src/services/node-operator-deletion.ts`), the ones you can act on first, then oldest
first, with the reason SAM recorded.
Two reasons mean SAM can never finish by itself, because the node has no server ID and only the
exact credential it was created with could prove no server exists:

- `teardown_credential_generation_changed`: that platform credential was re-saved or rotated
  since. A re-saved credential is never accepted as proof: SAM cannot show it is the same
  provider account.
- `teardown_allocation_unresolved`: the create failed before SAM got a server ID, and either
  the credential's complete inventory shows no server (Hetzner), or the provider's inventory
  cannot be read as complete at all (GCP and the other providers;
  `reconcileStrictProviderlessVm()`). SAM keeps retrying once per failure backoff (a late
  server would still be found and deleted) but never treats an empty list as proof.

A node whose provisioning stopped before the provider identity claim is not stuck: it still
carries the absence proof written when its row was created, and the cleanup sweep removes it on
its first pass without asking the provider (`isNeverRequestedVmPlaceholder()` in
`apps/api/src/services/node-never-requested-placeholder.ts`). A typical cause is **Node
allocation plan is no longer current** reported by the first plan check. A failure after that
claim but before the create (the second plan check, or tunnel preparation) is not recognised:
the claim has already cleared the proof, so the row is treated like one whose create may have
been sent. A node in `error` whose create may have been sent and that has no server ID
is moved to `destroying` after its first failed cleanup attempt
(`releaseNodeCleanupClaim()`). It then shows its cleanup-blocked reason, is listed here when it
runs on SAM's own capacity, and appears in the `node_destroying_too_long` anomaly, rather than
retrying unseen.

**Remove…** is offered only when the refusal means SAM cannot see the server
(`OPERATOR_REMOVABLE_BLOCK_REASONS` in `packages/shared`: the two above,
`teardown_credential_unavailable`, `teardown_instance_not_visible` and `provenance`). A refusal
that means the server may be live (a delete the provider refused or never confirmed, or an
ownership mismatch) shows a note to resolve it at the provider instead.

After checking the provider's console yourself, select **Remove…**, type the node ID and say what
you checked (`recordOperatorNodeDeletion()`). An agent sign-in session may do this on a person's
behalf while `operations.operatorNodeDeletionAllowAgentSessions` is on (the default, by owner
decision); turn it off to require a person's own session. The audit entry records whether an agent
made the request either way.

![The Remove a stuck node dialog. It says to check Hetzner first and continue only if it has no server for the node's name and label, shown as copyable chips, and that SAM checks again and refuses if it finds the server. The typed node ID reads Matches, What did you check? is filled in with "Searched the Hetzner console by name and label.", and Remove node sits beside Cancel.](/images/docs/admin-stuck-node-remove.png)

1. SAM asks the provider with the node's own credential, or every enabled platform credential if
   that one no longer resolves (never the owner's own credentials), and refuses if any returns a
   server for the node. If a SAM credential exists but cannot be read, it asks you to retry. A node with no server ID whose ownership labels cannot be built is
   refused while a credential could look.
2. It writes the audit entry (your note, name, time, and what the lookup could check) to the
   Operations audit log (`admin_operator_node_deletion`) **before** anything changes, and changes
   nothing if that write fails.
3. It records the attested termination proof in one database write that re-checks the exact
   refusal you were shown, that no workspace is active or pending, that no live task holds a
   placement claim on the node, that no Cloudflare build is reserved on it, and that its heartbeat
   is stale. It also refuses a node with no
   server ID created inside the provisioning window.

It deletes nothing at the provider. The removal is recorded as `operator_attested_manual_deletion`
(`deleted_by_operator`) in the node's health events. Nodes on a user's own cloud account are
refused here; their owner removes them from the node page.

Blocked nodes show the time and reason in their error message on the node list and detail page, as **Cleanup blocked since** _time_ followed by reason codes; [A node won't go away](/docs/guides/session-troubleshooting/#a-node-wont-go-away) explains each one.

## Provider deletion in the cleanup cron

The cleanup cron starts a VM deletion and confirms it on a later run instead of waiting for it, for providers whose delete runs as a long operation (GCP today). Two settings bound it:

- `operations.nodeProviderDeletionRequestTimeoutMs` is the time one cleanup attempt may take to start a deletion or read its result: the log capture before teardown, provider sign-in, the ownership check and the delete request. The default is 15,000 milliseconds (15 seconds); admins can set a whole number from 1,000 to 60,000. A cleanup phase starts an attempt only while at least a third of this value (and never more than half the phase budget) remains, so a long value cannot stop cleanup from starting.
- `operations.nodeProviderDeletionConfirmMaxMs` is how long a started deletion may stay unconfirmed. After it, the node shows the cleanup reason `teardown_deletion_unconfirmed` and SAM records **VM may still exist at provider** in **Admin → Errors**, then checks again hourly. The default is 1,800,000 milliseconds (30 minutes); admins can set a whole number from 60,000 to 86,400,000.

An idle GCP node is normally removed within two cron runs (about 10 minutes) of its first cleanup attempt: the first run sends the delete, the next confirms it from GCP's own record and removes the node.

## Lifecycle latency monitoring

SAM watches how long workspaces, nodes, session sleeps and session wakes stay in states that should
end on their own within minutes, and records an error in **Admin → Errors** when one takes too long.
The hourly platform-feedback triage groups those errors and, when a feedback project and an incident
trigger are configured, files them as incidents for that project's agents to investigate.

- **States are sampled every five minutes.** The watchdog records when it first sees a workspace,
  node, session sleep or session wake in a watched state, and when that episode ends
  (`lifecycle_state_observations` and `lifecycle_state_episodes`, migration
  `0220_lifecycle_state_observations.sql`). It reads the status columns only, so no part of SAM has
  to report anything. Because it samples, an episode is noticed up to five minutes after it starts,
  and episodes shorter than one sample are not recorded.
- **Slow states, every five minutes.** The latency watchdog (`runLifecycleLatencyWatchdog` in
  `apps/api/src/services/lifecycle-latency/watchdog.ts`) records one warning per slow episode:
  **Lifecycle latency budget exceeded: _entity_ _state_**, for example
  `Lifecycle latency budget exceeded: workspace stopping`. The error's context carries the entity ID,
  when the watchdog first saw it in the state, how long it has been there and its last error message. A later, separate
  episode for the same entity is reported again.
- **Regressions, once a day.** At 03:00 UTC the daily check
  (`runLifecycleLatencyDailyEvaluation` in `daily-evaluation.ts`) computes the median, p95 and longest
  observed time spent in each watched state over the last 24 hours. It records
  **Lifecycle latency regression: _entity_ _state_** when the p95 is over the state's budget, or more
  than `lifecycleLatency.regressionPercent` of its p95 over the previous 7 days. Every run logs a
  `lifecycle_latency.daily_summary` line with those numbers for every watched state.
- **Phase timings are stored.** The phase durations the VM agent reports for provisioning,
  workspace setup, the background GitHub CLI install, sleep, checkpoint and wake, and the TaskRunner's step durations, are written to
  `lifecycle_phase_timings` (migration `0250_lifecycle_phase_timings.sql`) by
  `recordLifecycleTimings` and `recordRunnerPhase`, one row per phase, as well as being logged.
  The daily check purges them with the same `lifecycleLatency.retentionDays`.

Watched states and their **Operations** budgets, in minutes. Set a budget to 0 to turn off both the
watchdog and the daily check for that state.

| Setting                                         | Default | What it watches                                            |
| ----------------------------------------------- | ------- | ---------------------------------------------------------- |
| `lifecycleLatency.workspacePendingMinutes`      | 15      | A workspace in `pending`                                   |
| `lifecycleLatency.workspaceCreatingMinutes`     | 15      | A workspace in `creating`                                  |
| `lifecycleLatency.workspaceRecoveryMinutes`     | 15      | A workspace in `recovery`                                  |
| `lifecycleLatency.workspaceStoppingMinutes`     | 10      | A workspace in `stopping`, including deletion confirmation |
| `lifecycleLatency.nodePendingMinutes`           | 15      | A node in `pending`                                        |
| `lifecycleLatency.nodeCreatingMinutes`          | 15      | A node in `creating`                                       |
| `lifecycleLatency.nodeRecoveryMinutes`          | 15      | A node in `recovery`                                       |
| `lifecycleLatency.nodeStoppingMinutes`          | 20      | A node in `stopping`                                       |
| `lifecycleLatency.sessionSleepPreparingMinutes` | 15      | A session sleep capturing its snapshot (`preparing`)       |
| `lifecycleLatency.sessionSleepStoppingMinutes`  | 15      | A session sleep stopping its workspace (`stopping`)        |
| `lifecycleLatency.sessionWakingMinutes`         | 15      | A session wake in progress (`waking`)                      |

The rest control the checks themselves:

| Setting                                         | Default | Range      | What it controls                                                                                                                             |
| ----------------------------------------------- | ------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `lifecycleLatency.alertsPerStatePerTick`        | 5       | 1–20       | Slow episodes recorded per state in one run. Older episodes first; the rest are recorded on later runs                                       |
| `lifecycleLatency.observationsPerSourcePerTick` | 200     | 10–1,000   | Rows in watched states sampled per table in one run, oldest first. A truncated sample is logged and does not close episodes it could not see |
| `lifecycleLatency.regressionPercent`            | 200     | 101–10,000 | How far above its previous 7-day p95 a state's 24-hour p95 must be to count as a regression                                                  |
| `lifecycleLatency.minSamples`                   | 5       | 1–10,000   | Fewest finished episodes in a window before the daily check judges it                                                                        |
| `lifecycleLatency.retentionDays`                | 30      | 8–365      | Days finished episodes and stored phase timings are kept                                                                                     |
| `lifecycleLatency.evaluationSampleLimit`        | 2,000   | 10–20,000  | Most recent finished episodes the daily check reads per state                                                                                |

## Health & cost

**Admin → Spend and health → Health & cost** (`/admin/health-cost`, superadmins only) shows how
this installation's machines are doing over the last 7 days, the last 30 days, or the month so far.
Everything except the Cloudflare card is computed from records SAM already keeps when the page
loads; the Cloudflare card reads a small daily snapshot (below). The page is served by `GET /api/admin/health-cost?range=7d|30d|month`, which calls the
shared `installationHealth` operation (`packages/operations/src/insights-installation.ts`).

- **Compute spend per provider per week.** Each cloud machine's running time multiplied by the
  hourly price recorded on it when it was created (`nodes.provider_instance_price_hourly_micros`),
  summed per machine. Workspaces share machines, so a machine is counted once however many
  workspaces ran on it. A machine's running time ends when it reaches `destroying`, `destroyed`,
  `deleted` or `error`. Machines you brought yourself and Instant containers cost no provider money
  and are left out. Costs are estimates at list prices: they include machines on people's own
  cloud accounts as well as the platform's, and exclude discounts, storage and traffic. A machine
  removed with an explicit delete loses its row, so its time is not counted. Each provider records
  prices in its own currency (Hetzner in EUR, Google Cloud in USD) and SAM keeps no exchange
  rates, so spend is shown per currency, for example "€1,234 · $567", with one weekly chart per
  currency. A machine with no recorded price is counted under "without a price".
- **Warm machine reuse.** The share of workspace placements that went onto a machine that already
  existed: an earlier workspace exists on that machine, or the node decision log recorded a
  warm-pool claim on it since its previous workspace. The note under it gives how many of those
  placements came from the warm pool. A claim given back unused, or whose workspace was later
  deleted, is not counted, so the warm-pool number is always part of the reuse number. The node
  decision log keeps `operations.nodeDecisionLogRetentionDays` (14 by default), so placements older
  than that are never credited to the warm pool. If a machine's first workspace row is
  later removed and its next placement packed onto it without a warm-pool claim, that placement
  reads as new, so the rate is a lower bound.
- **Agents per busy machine.** Agents running at once on a machine, averaged over the time it had
  at least one running. Running time comes from resource telemetry (first to last sample while a
  workspace ran), not from the compute ledger, which runs from a workspace's creation to its
  deletion and would count stopped workspaces that were not deleted yet.
- **Slowest 5% vs budget.** The p95 of each [lifecycle latency](#lifecycle-latency-monitoring)
  state in the range against its budget. A state is over budget when it has at least
  `lifecycleLatency.minSamples` finished episodes and its p95 is above the budget. Times are the
  watchdog's sampled lower bounds, the same ones the daily check uses (first to last sample of an
  episode), so a state seen in only one sample reads 0s. The page also
  shows rows stuck past their budget right now and links any open incident the watchdog or daily
  check raised for that state. A state whose budget is 0 is not watched and not shown.
- **Why new machines were created.** For the first workspace on each new machine, the reasons the
  capacity check gave for turning down every existing machine it considered, in its own words. A
  machine is counted once under each reason it recorded. "No other machine in the pool to try" means
  there was nothing to reuse.
- **Cloudflare.** An estimate of what the Cloudflare account costs this month, in USD, kept apart
  from compute spend: the month so far, a projection for the month, the five product lines with
  the highest projected cost, everything else summed, and the daily cost for the last 30 days.
  The projection is what is already spent plus the average of the last
  `insights.healthCloudflareProjectionDays` days (7) for each remaining day, not the month's
  running average, so an early spike does not inflate it. Storage (D1, KV, R2) projects as what
  the observed days already accrued plus the latest stored level for each remaining day. It is an estimate
  from Cloudflare's billed usage analytics at list prices, not an invoice: it covers every Worker
  on the Cloudflare account (not only this installation's), and leaves out the $5 Workers Paid
  subscription, R2 operations, and container CPU and disk. The month shown is the month of the
  latest stored day, so on the 1st it is still the previous month's total.

A section that cannot be read is named at the top of the page; the others still show. These
**Operations** settings bound how much the page reads; when a read reaches its cap the page says
the number is a lower bound.

| Setting                                   | Default | Range       | What it controls                                                               |
| ----------------------------------------- | ------- | ----------- | ------------------------------------------------------------------------------ |
| `insights.healthMaxNodes`                 | 5,000   | 100–50,000  | Machines read for compute spend: still running first, then most recently ended |
| `insights.healthMaxPlacements`            | 30,000  | 100–200,000 | Workspace placements read for reuse and new-machine reasons                    |
| `insights.healthMaxRuns`                  | 30,000  | 100–200,000 | Running intervals read for agents per busy machine                             |
| `insights.healthMaxReasons`               | 30      | 5–200       | New-machine reasons listed, most common first; the rest are counted            |
| `insights.healthSpendWeeks`               | 6       | 1–26        | Weeks shown in the compute spend chart and the reuse sparkline                 |
| `insights.healthCloudflareSeriesDays`     | 30      | 7–62        | Days of daily cost shown in the Cloudflare card                                |
| `insights.healthCloudflareProjectionDays` | 7       | 1–31        | Recent days whose daily average projects the rest of the month                 |
| `insights.healthCloudflareTopLines`       | 5       | 1–19        | Cloudflare product lines listed by projected cost; the rest are summed         |

### Cloudflare cost snapshot

A daily job (the `0 3 * * *` cron, `runCloudflareCostSnapshot()` in
`apps/api/src/services/cloudflare-cost-snapshot.ts`) asks Cloudflare's GraphQL analytics API for
the last complete days and stores one row per day per product line in `installation_cost_daily`:
usage, unit, estimated USD cost and fetch time. It uses the same request and the same billed
fields as `pnpm quality:cloudflare-cost` (`packages/shared/src/cloudflare-cost/`): Durable Object
duration from `durableObjectsPeriodicGroups.sum.duration`, Workers requests without tail-worker
invocations, Workers CPU, Durable Object requests and storage operations, D1 rows and storage, KV
operations and storage, R2 storage, Workers AI neurons and container memory. A day's cost is its
share of the month: the monthly allowance is used up by the month's earliest days, so a month
whose earlier days were never collected (a new installation, or a gap older than 31 days) shows
a lower cost than Cloudflare will bill.

Every run fetches its whole window again in one request and overwrites those days, so late
analytics and missed days fill in by themselves. A day the response has no usage for at all is
not written, so an analytics outage cannot replace stored days with zeros; the card counts such a
day as missing. Cloudflare serves at most the last 31 days, so a
gap older than that cannot be filled and the card counts those days as $0 and says how many.
**Refresh now** on the card runs the job immediately, at most once per
`insights.cloudflareCostRefreshMinSeconds`. A failed Cloudflare request is recorded and
shown on the card; a run that fails for any reason does not affect the other daily jobs.

The job uses the Worker's existing `CF_API_TOKEN` and `CF_ACCOUNT_ID` secrets. The token needs
**Account → Account Analytics → Read** (Admin Analytics' Analytics Engine queries need it too).
Without the secrets the card says what to set; without the permission it says the token cannot
read account analytics. The rest of the page still loads. You can add the permission to the existing token in
the Cloudflare dashboard; no redeploy is needed.

| Setting                                    | Default | Range       | What it controls                                                                                                    |
| ------------------------------------------ | ------- | ----------- | ------------------------------------------------------------------------------------------------------------------- |
| `insights.cloudflareCostBackfillDays`      | 30      | 1–31        | Complete days each run fetches and stores again                                                                     |
| `insights.cloudflareCostRefreshMinSeconds` | 60      | 10–3,600    | Minimum seconds between Refresh now presses; the daily run is not limited                                           |
| `insights.cloudflareCostQueryLimit`        | 10,000  | 100–100,000 | Rows per analytics dataset one request may return; reaching it fails the run rather than storing a partial estimate |

**Admin → Costs** covers LLM spend only. Its compute card links here: the earlier flat
vCPU-hour estimate (`COMPUTE_VCPU_HOUR_COST_USD`) was removed in favour of the per-machine prices
above.

## Analytics

**Admin → Analytics** (under **Spend and health**) shows how the installation is used: summary
figures, **AI Usage**, **Daily Active Users**, **Feature Adoption**, **Website Traffic** and **Top
Events**, over the period you pick, with **Refresh**. It no longer has the sign-up funnel, the
geography map or the retention cohorts. For how work moves through a project, open that project's
[Insights](/docs/guides/insights/); for what the installation costs, see
[Health & cost](#health--cost).

## Linked work

These **Operations** settings control automatic links between chats, ideas, library files and pull requests. Links that mean work (a chat working on, creating or editing something) are always kept; links that only record reading or viewing are capped.

| Setting                                       | Default | Range          | What it controls                                                                                                            |
| --------------------------------------------- | ------- | -------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `operations.resourceLinkTouchIntervalMs`      | 300,000 | 0–86,400,000   | Minimum time between writes for repeated automatic links                                                                    |
| `operations.resourceLinkWeakPerTarget`        | 100     | 1–10,000       | Weak automatic links kept for one target                                                                                    |
| `operations.resourceLinkWeakCleanupBatchSize` | 100     | 1–1,000        | Excess weak links removed per write when a cap is lowered                                                                   |
| `operations.resourceLinkProjectCap`           | 100,000 | 100–10,000,000 | Project link count above which new weak links are skipped                                                                   |
| `operations.resourceLinkListCap`              | 50      | 1–500          | Items in each linked work context list                                                                                      |
| `operations.resourceLinkBatchTargetLimit`     | 100     | 1–500          | Targets in one batched list lookup                                                                                          |
| `operations.resourceLinkBatchPerTargetCap`    | 50      | 1–100          | Session links returned per batched target                                                                                   |
| `operations.resourceLinkContextMaxLength`     | 500     | 1–5,000        | Characters kept in an explicit link note                                                                                    |
| `operations.agentIdeaContextMaxLength`        | 20,000  | 500–200,000    | Characters of a linked idea included in an agent's session bootstrap                                                        |
| `operations.agentLinkedListCap`               | 12      | 1–50           | Related items in each agent context list                                                                                    |
| `operations.agentLinkedUpdatesCap`            | 5       | 1–50           | Recent idea notes in agent context                                                                                          |
| `operations.agentLinkedTextMaxLength`         | 300     | 50–2,000       | Characters in each related text field sent to an agent                                                                      |
| `operations.agentLinkedMaxBytes`              | 24,000  | 2,000–36,000   | Serialized bytes in the related context sent to an agent                                                                    |
| `operations.agentIdeaContentPageLength`       | 65,536  | 1,000–65,536   | Idea content read in one `ideas_read` method `get` call; a continuation notice names the next offset when a page is shorter |

If you lower the cap on read and view links below what a target already has, nothing is removed straight away: each new read or view link to that target then removes at most one batch of them, until the target is back under the cap. Reading the same thing again doesn't count as a new link.

## Agent instructions

These **Collaboration** settings bound the size of the `get_instructions` payload every agent
reads at session start. Pinned policies and the task are never trimmed by them. Every policy is
pinned until a project admin unpins it in [**Agent Context → Policies**](/docs/guides/agent-context/#pinned-or-on-demand). While every policy is
pinned, setting the three character budgets to their maximum returns the unbudgeted payload. To
undo an unpin, pin the policy again. The section budgets count characters of rendered text; the
total counts characters of the serialized payload, so the three do not simply add up.

| Setting                                     | Default | Range            | What it controls                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------- | ------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `instructions.totalMaxChars`                | 120,000 | 10,000–2,000,000 | Serialized payload size. Over it, knowledge then on-demand policy text are trimmed. If pinned policies, the task and the indexes alone exceed it, only those are sent, with a note. Claude Code saves tool results over about 50,000 characters to a file, so set about 48,000 for inline delivery once enough policies are on demand |
| `instructions.knowledgeMaxChars`            | 20,000  | 1,000–2,000,000  | Knowledge block including the entity index. Lowest-ranked observations go first and the index states how many                                                                                                                                                                                                                         |
| `instructions.onDemandPolicyMaxChars`       | 12,000  | 0–2,000,000      | Full text of on-demand policies that match the task. Every on-demand policy is still listed by title and id                                                                                                                                                                                                                           |
| `instructions.onDemandPolicyMaxPerCategory` | 5       | 0–200            | On-demand policies of one category shown in full in one session                                                                                                                                                                                                                                                                       |
| `instructions.onDemandPolicyMinRelevance`   | 2       | 1–100            | Score an on-demand policy needs to be shown in full: 2 per distinctive title word and 1 per distinctive body word found in the task                                                                                                                                                                                                   |

## Workflows

These limit [workflows](/docs/guides/workflows/), under the **Operations** category. Every value is a whole number from 1 to the maximum shown.

| Setting                             | Default     | Maximum     | What it limits                                                           |
| ----------------------------------- | ----------- | ----------- | ------------------------------------------------------------------------ |
| `workflow.maxSteps`                 | 25          | 25          | Steps in one workflow plan                                               |
| `workflow.maxParallelSteps`         | 2           | 10          | Steps of one workflow running at once                                    |
| `workflow.maxActiveRuns`            | 10          | 25          | Workflows running at once in one project                                 |
| `workflow.lifetimeMs`               | 259,200,000 | 604,800,000 | Milliseconds a workflow may run (72 hours) before it needs attention     |
| `workflow.maxLaunchesPerCycle`      | 2           | 5           | Workflow steps SAM starts in one project scheduling cycle                |
| `workflow.launchRetryLimit`         | 5           | 10          | Attempts to confirm that a step started before the step fails            |
| `workflow.launchRetryBackoffMs`     | 30,000      | 300,000     | Milliseconds before the first retry of an unconfirmed step start         |
| `workflow.repositoryCheckTimeoutMs` | 5,000       | 10,000      | Milliseconds for each repository access check before a step starts       |
| `workflow.handoffMaxChars`          | 8,000       | 16,000      | Characters of a finished step's summary passed to the steps that need it |

## AI spending limit per user

When agents' model calls go through SAM (the **SAM** provider mode, or the installation's platform
credential), each user can set daily token limits and a monthly cost cap in **Settings → Usage →
Budget Controls**. Set `aiProxy.perUserMonthlyCostCeilingUsd` (whole US dollars, `0` = none) to put
a ceiling over every user's own cap:

- It is per user, not a total across users. No user can spend more than it in a UTC month, and
  nobody can save a cap above it; clearing their own cap leaves the ceiling in place. In Budget
  Controls their cap reads **Monthly Cost Cap (administrator limit)** when the ceiling is the one
  that applies, and an empty cap field in **Budget Settings** says **Administrator limit**.
- It counts only calls paid with the platform key. Calls on a user's or project's own account are
  not counted.
- With Cloudflare AI Gateway, it takes effect within minutes: SAM adds its own estimate of recent
  calls to the gateway's hourly total. `aiProxy.costEstimateGatewayLagSeconds` sets how far back
  both are counted, to cover gateway logs that arrive late.
- A gateway installation without the Cloudflare account API (`CF_API_TOKEN`) cannot price spend, so
  neither the ceiling nor users' caps apply there.

A user who reaches a limit sees **AI usage limit reached** in their chat
([what they can do](/docs/guides/session-troubleshooting/#ai-usage-limit-reached)). The full
behavior is in the [configuration reference](/docs/reference/configuration/).

## AI models

These control [AI models for agents](/docs/guides/ai-models-for-agents/): the Cloudflare-hosted models agents call with `run_ai_model`.

| Setting                                 | Default                              | Range             | What it controls                                                                                                  |
| --------------------------------------- | ------------------------------------ | ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| `aiModels.enabled`                      | on                                   | on/off            | Whether agents may call models at all. Off refuses every call in every project                                    |
| `aiModels.defaultCategories`            | decision, extraction, classification | any of the groups | Model groups that are on for projects that have not chosen their own models                                       |
| `aiModels.defaultMonthlyBudgetCents`    | 500                                  | 0–10,000,000      | Monthly spending limit per project, in US cents, when the project has not set one                                 |
| `aiModels.maxMonthlyBudgetCents`        | 5,000                                | 0–100,000,000     | Highest monthly limit, in US cents, a project owner or admin can set                                              |
| `aiModels.callTimeoutSeconds`           | 55                                   | 5–900             | Seconds one model call may run                                                                                    |
| `aiModels.schemaTimeoutSeconds`         | 10                                   | 1–60              | Seconds to wait for Cloudflare when an agent asks for a model's input schema                                      |
| `aiModels.maxFileReferences`            | 16                                   | 0–100             | Workspace files one call may include as `{"$file": path}`; 0 turns file inputs off                                |
| `aiModels.maxInputBytes`                | 10,485,760                           | 1,024–52,428,800  | Largest request one call may send, including workspace files                                                      |
| `aiModels.maxInlineOutputBytes`         | 32,768                               | 1,024–1,048,576   | Largest output returned to the agent inline; bigger or binary outputs are saved as workspace files                |
| `aiModels.unpricedCallEstimateMicroUsd` | 10,000                               | 0–10,000,000      | Charge per call, in millionths of a dollar, for models without a published price                                  |
| `aiModels.reservationOutputTokens`      | 4,096                                | 1–1,000,000       | Output tokens held from the budget before a text call that does not set `max_tokens`; real usage is charged after |
| `aiModels.catalogCacheSeconds`          | 21,600                               | 60–604,800        | Seconds the Cloudflare model catalog is cached                                                                    |

Lowering the maximum also caps projects that set a higher limit earlier.

### Project Overview brief

The [brief](/docs/guides/project-overview/#the-brief) at the top of each Project Overview is
written by a small model (Gemma 4 26B on Workers AI) through SAM's AI Gateway, on the platform's
account. These bound how often it runs.

| Setting                              | Default | Range    | What it controls                                                                                                  |
| ------------------------------------ | ------- | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `overviewBrief.enabled`              | on      | on/off   | Whether briefs are written and shown. Off: no model calls, and every Overview is just its sections                |
| `overviewBrief.minIntervalMinutes`   | 30      | 1–1,440  | Fewest minutes between two briefs for one project. A change sooner waits, and the old brief is shown dimmed       |
| `overviewBrief.dailyCap`             | 24      | 0–288    | Most briefs one project may write in a UTC day, failed attempts included. 0 stops new briefs                      |
| `overviewBrief.checkIntervalSeconds` | 60      | 10–3,600 | Fewest seconds between two checks of whether a project's facts changed; each check is one batch of database reads |

At the defaults one project costs at most 24 model calls a day. A call sends at most about 3,000
input tokens (the instructions and up to eight items of each kind) and gets at most 400 back, so at
the model's published price ($0.10 per million input and $0.30 per million output tokens) a call
costs at most about $0.0004: about $0.01 per project per day and $0.30 per project per month in the
worst case. Quiet projects make no calls.

When an [OpenAI-compatible model server](#use-an-openai-compatible-model-server) is set, the brief
goes there instead, with the titles model (`llm.openAICompatible.taskTitleModel`, else
`llm.openAICompatible.model`). The same call limits apply; the price is that server's. With no model
route at all, briefs are not written and each Overview is just its sections.

<!-- Verified: services/project-brief/refresh.ts:callModel (purpose 'taskTitle'),
     services/ai-proxy-shared.ts:fetchWorkersAIChatCompletion, services/llm-chat-target.ts. -->

## Email

These limit [email triggers](/docs/guides/email-triggers/) (preview). Every value is a whole number.

| Setting                               | Default   | Range            | What it limits                                                                                                                     |
| ------------------------------------- | --------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `agentEmail.maxInboundBytes`          | 5,242,880 | 1,024–26,214,400 | Bytes in one email an agent address accepts (5 MiB). Larger mail is rejected                                                       |
| `agentEmail.maxBodyChars`             | 12,000    | 200–100,000      | Characters of an email body placed in the agent's prompt                                                                           |
| `agentEmail.maxReplyChars`            | 20,000    | 100–200,000      | Characters in one reply an agent sends                                                                                             |
| `agentEmail.maxRepliesPerRun`         | 5         | 1–50             | Replies one email-started run can send. Failed attempts count                                                                      |
| `agentEmail.maxAllowedSenders`        | 20        | 1–200            | Allowed senders one email trigger can list                                                                                         |
| `agentEmail.inboundPerTriggerPerHour` | 20        | 1–10,000         | Emails one email trigger accepts per hour                                                                                          |
| `agentEmail.processingLeaseSeconds`   | 120       | 10–3,600         | Seconds one attempt to start the agent owns an email before a retry may take over; the retry sweep waits no longer for one attempt |
| `agentEmail.loopbackPerHour`          | 10        | 1–100            | Loopback test emails one superadmin can send per hour                                                                              |
| `agentEmail.setupRunsPerHour`         | 10        | 1–100            | Times one superadmin can run the agent email setup per hour; each run calls Cloudflare                                             |
| `agentEmail.maxDeliveryAttempts`      | 5         | 1–20             | Attempts to start the agent for one accepted email before SAM gives up on it                                                       |
| `agentEmail.retryBaseSeconds`         | 60        | 10–3,600         | Seconds before the first retry; each later retry waits twice as long                                                               |
| `agentEmail.retryMaxSeconds`          | 900       | 60–86,400        | Longest wait between two retries of one email                                                                                      |
| `agentEmail.recoveryBatchSize`        | 10        | 1–100            | Emails one 5-minute recovery sweep retries                                                                                         |

## Operations debugger tools

The **Operations project** is the private project you select in **Admin → Integrations**
(it receives Report Issue drafts and automated triage; see
[Reporting Issues](/docs/guides/reporting-issues/#for-operators-where-reports-land)). SAM is adding
debugger tools that let its agents look across every user's nodes, workspaces and sessions. Two
**Operations** settings control them:

| Setting                                             | Default | Values                                      | What it controls                                                                                                                                           |
| --------------------------------------------------- | ------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operations.debuggerTools`                          | `off`   | `off`, `read`, `read_ask`, `read_auto_safe` | Which debugger tools Operations agents may use. `off` hides and refuses all of them                                                                        |
| `operations.auditRetentionDays`                     | 90      | 1–3,650                                     | Days each debugger tool audit record is kept before the daily 03:00 UTC cleanup deletes it                                                                 |
| `operations.operatorNodeDeletionAllowAgentSessions` | on      | on/off                                      | Let an agent sign-in session remove a stuck SAM-capacity node on a person's behalf (Stuck nodes). Off: only a person's own session can. Read with no cache |

`ops_get_access_status` reports this setting, the capabilities a task has, and why any are
refused. The read tools and the [approved actions](#approved-actions) below all use the gate
below. What each value allows:

- `off`: none. This is the default on new and updated installations.
- `read`: the read-only tools below.
- `read_ask`: read-only tools, plus actions that each need a person to approve them.
- `read_auto_safe`: like `read_ask`, but low-risk actions run without approval. Deleting things
  always needs approval.

The read tools are designed to return **raw** node diagnostics, such as unredacted logs, so only
turn this on for an installation whose superadmins you trust. A debugger tool works only when **all** of
these are true, and SAM checks every one again on every call:

1. this setting allows what the tool does (`read`, or an action);
2. the agent is running in the Operations project;
3. the agent is running a task (a task-scoped token), not a token without a task;
4. the person who owns that task is an active superadmin **at the time of the call**. Demoting or
   suspending them stops their running tasks' access on the next call.

Turning the setting down applies to the next call; it is not cached. Agents in other projects never
see these tools, and the private incident tools (`list_incident_queue` and the rest) are now listed
only to the Operations project too. Debugger tool calls are recorded in an audit log with the acting
user, task, tool and target. `ops_get_access_status` records only calls made by a task inside the
Operations project.

### Read tools

With the setting at `read` or above, agents in the Operations project get these tools. They read
across every user of the installation. Everything they return that a user, agent or node process
wrote (log lines, error messages, event text) comes back marked as untrusted data, and the agent
is told never to follow instructions found in it.

| Tool                                                             | What it answers                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ops_find_anomalies`                                             | What is broken now: empty nodes past the warm-node cleanup grace, stale heartbeats, nodes stuck destroying, running workspaces whose task ended, idle in-progress tasks, snapshot failures, wakes stuck waking, deletion quarantine, pending incidents |
| `ops_list_nodes`                                                 | Every node with status, health, last heartbeat and metrics, age, owner and workspace counts                                                                                                                                                            |
| `ops_get_node`                                                   | One node with its lifecycle state, placement explanation, workspaces, health events and recent incidents                                                                                                                                               |
| `ops_get_session_story`                                          | Everything recorded about one task, chat session or workspace in one answer                                                                                                                                                                            |
| `ops_timeline`                                                   | One time-ordered list of events for a task, chat session, workspace or node, merged from every store                                                                                                                                                   |
| `ops_search_errors`                                              | Platform errors filtered by source, node, workspace, task, text and time                                                                                                                                                                               |
| `ops_query_worker_logs`                                          | The same Cloudflare Workers log search as **Admin → Logs**, sharing its per-user rate limit                                                                                                                                                            |
| `ops_node_logs`                                                  | A running node's logs, filtered on the server with `contains`, capped in lines and bytes                                                                                                                                                               |
| `ops_node_system_info`, `ops_node_events`, `ops_node_containers` | Live system info, agent events and containers from a running node                                                                                                                                                                                      |
| `ops_workspace_agent_sessions`                                   | Live agent sessions on a workspace                                                                                                                                                                                                                     |
| `ops_capture_debug_package`                                      | Saves a node's full debug package into the Operations project's library (see below)                                                                                                                                                                    |
| `ops_why_is_node_alive`                                          | Why a node still exists: its active workspaces, warm/claim state, the last keep/kill decisions and a plain verdict                                                                                                                                     |
| `ops_get_node_log_capture`                                       | One black box log capture (see below), filtered on the server with `source` and `contains`                                                                                                                                                             |

These tools reach a node through the same path as a node owner's own **Logs** and **System info**
views. When the Operations project's agent starts a task, its instructions include a short
debugging playbook: start with anomalies, then the timeline, then narrowly filtered logs, and only
then a debug package; keep the reported symptom exact; never paste raw logs into ideas, PRs or
knowledge.

### Debug packages

`ops_capture_debug_package` saves a node's debug package (cloud-init and system logs, the agent
log, Docker state, the agent's event and metrics databases) as
`/debug-packages/<node ID>/<time>.tar.gz` in the Operations project's
[library](/docs/guides/library/). The agent downloads it into its own workspace with
`download_library_file`. Packages are **raw and unredacted**: they can contain anything the node
logged. In the app only superadmins see them, and over MCP only tokens that pass the debugger-tool
check can list, download or display them; every MCP download is audited. A daily 03:00 UTC cleanup
deletes packages older than the retention period, oldest first, in batches of
`operations.debugPackagePurgeBatchSize` until none are left or `operations.debugPackagePurgeDeadlineMs`
(20 seconds by default, enough for thousands of packages) has passed; anything left continues the
next day. Packages left in a former Operations project are included. A copy an agent downloads into its workspace is not purged; the playbook tells
the agent to delete it when done. Capture stops and stores nothing if a package is larger than the
size cap, and each superadmin may make a limited number of capture attempts per hour (failed
attempts count).

### Read tool limits

| Setting                                           | Default    | Range         | What it controls                                                                                                                                                                                                |
| ------------------------------------------------- | ---------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operations.debugPackageRetentionDays`            | 7          | 1–90          | Days a debug package stays in the Operations library before the daily cleanup deletes it                                                                                                                        |
| `operations.debugPackageMaxBytes`                 | 20,971,520 | 1 MiB–32 MiB  | Largest debug package capture accepts (also limited by the library's upload limit). Capture holds the package and its encrypted copy in Worker memory, so the maximum leaves room under the 128 MB Worker limit |
| `operations.debugPackagePurgeBatchSize`           | 50         | 1–90          | Expired debug packages the daily cleanup deletes per batch                                                                                                                                                      |
| `operations.debugPackagePurgeDeadlineMs`          | 20,000     | 1,000–120,000 | Milliseconds the daily cleanup keeps deleting batches before it stops; the rest continues the next day                                                                                                          |
| `operations.debugPackageCapturesPerHour`          | 20         | 1–200         | Debug package capture attempts one superadmin may make per hour (attempts on an unreachable node or an oversized package count)                                                                                 |
| `operations.opsAnomalyEmptyNodeGraceMs`           | 900,000    | 0–7 days      | Extra time past the warm-node cleanup grace before an empty running node is reported                                                                                                                            |
| `operations.opsAnomalyTerminalTaskGraceMs`        | 900,000    | 0–7 days      | Time after a task ends before its still-running workspace is reported                                                                                                                                           |
| `operations.opsAnomalyIdleTaskMinutes`            | 60         | 1–10,080      | Minutes without task or workspace activity before an in-progress task is reported                                                                                                                               |
| `operations.opsAnomalyDestroyingNodeHours`        | 6          | 1–720         | Hours a node may stay destroying, counted from its last heartbeat, before its unfinished teardown is reported with any recorded cleanup refusal                                                                 |
| `operations.opsAnomalyWakingMinutes`              | 60         | 1–43,200      | Minutes a sleeping chat may stay waking, counted from its wake claim, before the wake is reported (`session_wake_stalled`), with no lookback limit; a provider-limit hold is reported only past its deadline    |
| `operations.opsAnomalyLookbackHours`              | 24         | 1–720         | Hours of snapshot failures and deletion-quarantine reports the anomaly check looks at                                                                                                                           |
| `operations.opsAnomalyIncidentDispatchStallHours` | 24         | 1–720         | Hours a pending private incident may wait without ever being dispatched to incident triage before the queue is reported (`incident_dispatch_stalled`) and the incident sweep warns                              |
| `operations.incidentIdeaReconcileBatchSize`       | 25         | 1–100         | Incident Ideas the hourly reconciliation checks per batch (one Durable Object read each) when it closes Ideas of ended incidents and adopts or retitles older ones                                              |
| `operations.incidentIdeaReconcileDeadlineMs`      | 20,000     | 1,000–120,000 | Milliseconds the hourly incident-Idea reconciliation keeps running batches; the rest continues the next hour                                                                                                    |
| `operations.incidentWatchRecentWindowHours`       | 168        | 24–720        | Hours behind a watched incident's recent occurrence count (`list_incident_queue`, `get_incident`, its Idea); older hourly counts are dropped                                                                    |
| `operations.incidentWatchSpikeWindowHours`        | 24         | 1–168         | Hours over which a watched incident's occurrences are counted to detect a spike (capped at the recent window)                                                                                                   |
| `operations.incidentWatchSpikeMinOccurrences`     | 50         | 1–1,000,000   | Occurrences in the spike window, since the latest watch decision, that return a watched incident to triage                                                                                                      |
| `operations.incidentWatchSpikeBaselineMultiplier` | 3          | 1–100         | A spike must also reach this multiple of the incident's earlier average per spike window, so a steadily noisy watched incident is not re-queued                                                                 |
| `operations.incidentWatchQuietExpiryHours`        | 336        | 24–2,160      | Hours without an occurrence after which a watched incident expires and its Idea is closed                                                                                                                       |
| `operations.opsAnomalyMaxPerClass`                | 25         | 1–200         | Findings returned per anomaly type; each type still reports its total                                                                                                                                           |
| `operations.opsNodeLogMaxLines`                   | 200        | 1–1,000       | Most log lines one `ops_node_logs` call returns                                                                                                                                                                 |
| `operations.opsNodeLogMaxBytes`                   | 65,536     | 1 KiB–1 MiB   | Most bytes of log text one `ops_node_logs` call returns                                                                                                                                                         |
| `operations.opsTimelineMaxEvents`                 | 200        | 10–1,000      | Most events one timeline returns; older ones are dropped and the answer says how to read them                                                                                                                   |
| `operations.opsTimelinePerSourceLimit`            | 100        | 5–500         | Most events one store contributes to a timeline                                                                                                                                                                 |
| `operations.opsTimelineDefaultWindowHours`        | 168        | 1–2,160       | Hours a timeline looks back when no start time is given                                                                                                                                                         |
| `operations.opsTimelineFanoutLimit`               | 2          | 1–5           | Chat sessions, workspaces and running nodes per timeline that get their own activity, boot log and live node event reads                                                                                        |
| `operations.opsEntityGraphRowCap`                 | 25         | 1–100         | Related tasks, workspaces, sessions, snapshots or nodes a session story or timeline reads per table                                                                                                             |
| `operations.opsWorkerLogDefaultWindowMinutes`     | 60         | 1–1,440       | Minutes of Worker logs `ops_query_worker_logs` covers when no start time is given                                                                                                                               |
| `operations.opsListMaxRows`                       | 100        | 1–500         | Most nodes, errors or log lines one list returns                                                                                                                                                                |
| `operations.opsTextFieldMaxLength`                | 2,000      | 100–20,000    | Characters of one free-text field (an error message, for example) a tool returns                                                                                                                                |

### Black box recorder, decision log and step traces

SAM keeps three records that outlive the node or session they describe:

- **Node decision log.** The node lifecycle, the cleanup sweep, the warm handoff, deployment-node
  teardown and operations actions each record one short row per keep or kill decision (kept
  active, marked warm, destroy attempted, skipped, a refused legacy credential recovery, and why). `ops_why_is_node_alive` reads it. Heartbeats only show that a node is reachable, never that
  it is idle.
- **Black box log captures.** Before SAM tears a node down, and when a node turns unhealthy, it
  saves the tail of the VM agent, systemd and cloud-init logs, gzipped, in R2. Teardown captures
  run only when the node sent a recent heartbeat, and a capture never delays teardown past its
  timeout. `ops_get_node` lists a node's captures and `ops_get_node_log_capture` reads one.
  Captures are raw logs, like debug packages.
- **Sleep, checkpoint and wake step traces.** For each sleep, checkpoint (an idle or operator
  snapshot that does not sleep the chat) or wake, the VM agent reports which steps ran, how long
  each took, the outcome, which step failed and the end of its error output. The outcome is
  `success`, `error`, or `degraded` when the capture finished but its snapshot is incomplete.
  Secrets and URL query strings are removed from the error output. They appear in
  `ops_get_session_story` and `ops_timeline`. Older VM agents report timings only, and label
  checkpoints as sleeps.

All three appear in `ops_timeline`. A daily 03:00 UTC cleanup deletes them after their retention
period.

### Approved actions

With the setting at `read_ask` or `read_auto_safe`, Operations agents can ask to act:

| Action                  | Acts on      | `read_ask`     | `read_auto_safe` |
| ----------------------- | ------------ | -------------- | ---------------- |
| `retry_snapshot`        | chat session | needs approval | runs at once     |
| `rerun_node_cleanup`    | node         | needs approval | runs at once     |
| `sleep_session`         | chat session | needs approval | needs approval   |
| `delete_workspace`      | workspace    | needs approval | needs approval   |
| `delete_node`           | node         | needs approval | needs approval   |
| `restart_vm_agent`      | node         | needs approval | needs approval   |
| `repair_node_callbacks` | node         | needs approval | needs approval   |
| `cancel_stuck_task`     | task         | needs approval | needs approval   |

1. The agent calls `ops_request_action` with the action, the target ID, a reason and a short
   evidence summary. SAM saves an approval record and, when approval is needed, sends the task's
   owner an **Approval Needed** notification.
2. Tap **Approve** or **Deny** on the approval card in the agent's conversation, or open the
   notification or **Admin → Approvals**. Any active superadmin can decide. The card shows the
   saved record (action, target, reason, status), never the agent's own text, and only offers the
   buttons in the project that requested the approval. The decision reaches the agent's chat as a
   new message, waking it if it is asleep.
3. The agent calls `ops_execute_action`. SAM checks the record is approved, not expired, for the
   same action and target, and was requested by that task (or the same conversation after it woke
   from sleep). It marks the record executed before running it, so one approval runs once.

Approval is the server record only. An agent cannot approve itself by writing in chat or by
quoting a log line, and `request_human_input` answers are never treated as approval. Each action
runs through the same code as the matching button in the app (for example, deleting a node uses
the same provider teardown as **Delete Node**). The result is saved on the record and shown on
**Admin → Approvals**. Requests and approvals expire after `operations.actionApprovalTtlMs`; ask
again once one has expired.

**Repair node callbacks** delivers a fresh credential over the independent authenticated
management channel without restarting workloads. It supports a running managed VM with
an updated agent and a configured private callback file, including an unhealthy deployment
server. The action preserves the same runtime's callback generation and waits for a new
heartbeat to prove health. Older agents return unsupported and require an operator upgrade;
restarting an old agent alone neither updates its binary nor replaces an expired credential.
See [VM Agent Reference](/docs/reference/vm-agent/#repairing-node-callbacks). The shared
executor is `apps/api/src/services/operations-actions/repair-node-callbacks.ts:repairNodeCallbacks`.

**Restart VM agent** goes ahead only when the server confirms that its saved callback credential
would let the restarted agent report: it is present, valid for this node and generation, and
valid for at least `operations.restartCredentialMinValidMinutes` more minutes. Otherwise the
action is recorded as unsupported with a reason and a next step, usually **Repair node
callbacks** first. Servers SAM cannot reach, and agent builds that cannot make the check, are
refused too. See [VM Agent Reference](/docs/reference/vm-agent/#restarting-the-agent-safely).

### Silent deployment servers

A deployment server that stops checking in keeps serving its app, so SAM reports it and does
nothing else: it never stops, restarts, redeploys or deletes a deployment server or its app
because it went quiet, and it does not change the stored health that placement reads. The
operational cron step `deployment_server_silence`
(`apps/api/src/scheduled/deployment-server-silence.ts:runDeploymentServerSilenceSweep`) does
this every five minutes:

- It records each silent episode once in `node_health_events`, as soon as a running deployment
  server is past its own stale bound (5 minutes), and says whether the server never reported or
  stopped reporting.
- After `operations.deploymentSilenceRaiseAfterMinutes` of silence (at least three stale bounds),
  and only when an earlier sweep already saw the episode, it raises it once: a warning in the
  platform error log, which the hourly triage turns into an incident, and an inbox item for the
  server's owner in each project the server hosts (the project's owner instead, when the server's
  owner can no longer be asked). The warning records how many owners were told. The item says the
  app may still be serving, that SAM did nothing to it, and what to check. A short blip, such as a
  control-plane deploy, raises nothing.
- If the owner's item or the operator's warning could not be written, SAM tries that part
  again while the server stays silent, up to `operations.deploymentSilenceDeliveryRetries`
  times, spaced by the silence wait and using raise slots left free in that sweep. Parts that
  landed are not repeated. After the last failed try the sweep logs
  `deployment_server_silence.delivery_abandoned`.
- Raises per tick are capped; a server raised less than `operations.deploymentSilenceFlapHours`
  ago is not raised again, and is looked at after every other silent server. If the step fails,
  the cron's completion log lists it under `failedSweeps`. The item closes by itself when the server checks in again, stops
  running, or no longer hosts the project's environment.

The deployment page shows health measured from the last heartbeat, so a silent server shows as
silent there too. `ops_find_anomalies` (`stale_node_heartbeat`) tells a server that never reported
apart from one that stopped.

| Setting                                         | Default | Range    | What it controls                                                                                                   |
| ----------------------------------------------- | ------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `operations.deploymentSilenceRaiseAfterMinutes` | 30      | 15–1,440 | Minutes of silence before SAM tells an operator and the owner (never less than three of the server's stale bounds) |
| `operations.deploymentSilenceFlapHours`         | 6       | 1–168    | Hours after one raise before the same server is raised again                                                       |
| `operations.deploymentSilenceScanCap`           | 25      | 1–200    | Silent servers one sweep looks at, longest silent first; the sweep logs how many it left                           |
| `operations.deploymentSilenceRaisesPerTick`     | 2       | 1–20     | Silences raised per sweep; items closed per sweep are capped at four times this                                    |
| `operations.deploymentSilenceDeliveryRetries`   | 3       | 0–10     | Retries of an owner item or warning that did not land; retries share the per-sweep raise cap. 0 turns them off     |

### Telemetry and approval settings

| Setting                                         | Default   | Range           | What it controls                                                                                                                                                                                                                                           |
| ----------------------------------------------- | --------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operations.nodeDecisionLogRetentionDays`       | 14        | 1–365           | Days node keep/kill decisions are kept                                                                                                                                                                                                                     |
| `operations.nodeDecisionDedupeWindowMs`         | 1,800,000 | 1 minute–1 day  | How long before the same repeated cleanup-sweep decision is recorded again                                                                                                                                                                                 |
| `operations.nodeLogCaptureRetentionDays`        | 7         | 1–90            | Days black box log captures are kept                                                                                                                                                                                                                       |
| `operations.nodeLogCaptureTimeoutMs`            | 5,000     | 500–30,000      | Longest a capture may add before node teardown goes ahead                                                                                                                                                                                                  |
| `operations.nodeLogCaptureLinesPerSource`       | 300       | 10–1,000        | Log lines captured from each of the VM agent, systemd and cloud-init                                                                                                                                                                                       |
| `operations.nodeLogCaptureMaxBytes`             | 1,000,000 | 10 KB–10 MB     | Largest uncompressed capture stored                                                                                                                                                                                                                        |
| `operations.nodeLogCaptureHeartbeatFreshnessMs` | 600,000   | 1 minute–1 day  | How recent a node's heartbeat must be for teardown to try a capture                                                                                                                                                                                        |
| `operations.snapshotTracesPerSession`           | 10        | 1–100           | Sleep, checkpoint and wake traces kept per chat                                                                                                                                                                                                            |
| `operations.snapshotTraceRetentionDays`         | 30        | 1–365           | Days step traces are kept                                                                                                                                                                                                                                  |
| `operations.snapshotManifestScrubBatchSize`     | 25        | 1–500           | Stored snapshot manifests rewritten per hourly run to remove signed URLs left by older VM agents (D1 and the R2 copy); the job stops scanning after a run finds none                                                                                       |
| `operations.actionApprovalTtlMs`                | 3,600,000 | 1 minute–7 days | How long a request waits for a decision, and an approval then stays usable                                                                                                                                                                                 |
| `operations.restartCredentialMinValidMinutes`   | 60        | 5–720           | Minutes a server's saved callback credential must still be valid for **Restart VM agent** to go ahead. A healthy server renews at half its 24-hour lifetime, so about 12 hours remain; the default is reached only after about 11 hours of failed renewals |
| `operations.actionApprovalRetentionDays`        | 90        | 1–365           | Days decided, expired and executed approval records are kept                                                                                                                                                                                               |
| `operations.debugAgentTraceRetentionDays`       | 180       | 1–365           | Days full debugging-agent run traces are kept                                                                                                                                                                                                              |
| `operations.debugAgentTraceWriteTimeoutMs`      | 5,000     | 500–30,000      | Longest saving a debugging-agent trace may add to a diagnosis                                                                                                                                                                                              |
| `operations.memoryPredictionShadowEnabled`      | On        | On or off       | Whether SAM records a memory prediction for each task it dispatches to a VM                                                                                                                                                                                |
| `operations.memoryPredictionRetentionDays`      | 180       | 1–365           | Days shadow memory predictions are kept                                                                                                                                                                                                                    |
| `operations.memoryPredictionTimeoutMs`          | 5,000     | 100–30,000      | Longest a memory prediction may run after a dispatch; after that it is abandoned                                                                                                                                                                           |

### Shadow memory predictions

SAM is testing whether it can predict how much memory a task will need. When a task is dispatched to
a VM, SAM records what each predictor would have said (`recordShadowMemoryPredictions()` in
`apps/api/src/services/memory-prediction/shadow.ts`). It changes nothing else: the memory request, the
reservation and the machine stay the same. It runs after the dispatch is saved, so it cannot delay a
task. A predictor that fails leaves no record and one warning in the logs.

Turn it off with `operations.memoryPredictionShadowEnabled` (on by default). Each record holds the
predictor's probability for five memory sizes (up to 1 GB, 1–2, 2–4, 4–8 and over 8 GB), whether the
task was a subtask, and the memory SAM really requested. It never holds text from the task. Records
are deleted with their task. Instant tasks are not predicted, because SAM reserves no memory for them.

| Predictor            | What it uses                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rules-v1`           | Words in the title and description, such as "implement" or "investigate", and whether the task is a subtask                                                        |
| `project-history-v1` | Memory peaks of up to 300 finished tasks among the project's 2,000 newest, split by subtask when there are at least 10 of that kind. No record without any history |

To compare the predictions with what tasks really used, sign in as a superadmin and open
`https://api.<your-domain>/api/admin/memory-predictions/scorecard`. Add `?days=` (1–365, default 30)
to change the period, and `?confidence=` (between 0 and 1, default 0.8) to change how sure a predictor
must be. The answer has one entry per predictor:

| Field                                                      | Meaning                                                                                                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `predictions`, `scored`                                    | Tasks predicted, and those that have finished with a measured peak. Every other number covers only the scored ones                    |
| `meanPeakGb`                                               | Average memory peak: the largest working set across all of a task's workspaces                                                        |
| `topBucketAccuracy`                                        | Share of tasks whose peak was in the predictor's most likely size                                                                     |
| `brierScore`                                               | Error of the whole set of probabilities. 0 is perfect, 0.8 is an even guess, 2 is worst                                               |
| `predictedRequest`, `actualRequest` → `underRequestedRate` | Share of tasks that used more than the request: the one the predictor would have made at that confidence, and the one SAM really made |
| `predictedRequest`, `actualRequest` → `meanRequestGb`      | Average size of those requests. `predictedRequest` counts "over 8 GB" as 12; `actualRequest` uses the real size                       |

A predictor is better than today's requests when both its `underRequestedRate` and its
`meanRequestGb` are lower. Compare two predictors only when they scored a similar number of tasks:
`project-history-v1` skips projects without history. `actualRequest` is empty when none of the scored
tasks recorded a memory reservation.

The measured peaks are kept 180 days, and are deleted with their workspace. After that a task still
counts in `predictions` but no longer in `scored`, or is scored on the workspaces that are left. Read
the scorecard for recent periods, and note the numbers you want to compare later.

## If the database can't be read

The page shows an error instead of guessing. Meanwhile SAM fails safe: the Connector switches
off, and cron sweeps, alarms, and the stalled-turn check stay switched off if they already
were. Sign-in and security checks refuse rather than fall back, and so does anything that needs the
linked-work, Account Map, GitHub trigger queue or workload identity limits. The SAM assistant
switches off, and shadow memory predictions stop. The collaboration, chat, workflow, email and Connector read limits, and the AI-model
settings, fall back to their code defaults; that includes the AI-model monthly limits, even ones you
lowered. A sleep save keeps the size limit SAM read last, or else the variable or 1 GiB. A chat that
goes to sleep meanwhile is kept for 365 days (longer if `SESSION_SNAPSHOT_TTL_DAYS` says so), so no
save is deleted early, and agents are told no number of days (`resolveSessionSnapshotLimits`). A
single saved value that SAM can't read stops the whole page from loading.

## Updating and rolling back

Updating to v2026.10.17 or later changes nothing by itself: no values are copied into the app, and
each setting keeps the value it had (from its variable, KV, or default) until someone saves one here.
New installations keep their defaults.

Releases before v2026.10.17 ignore values saved here: they read cron sweeps and alarms only
from KV, and the stalled-turn check only from its variable. Those releases can no longer be deployed
anyway ([Update forward, not back](/docs/guides/self-hosting/#update-forward-not-back)),
but if you run one, set the KV switches to the values you want and check them. Rolling back the
Worker doesn't roll back saved settings, and the tables that hold them must stay.

## Read deadlines

Superadmins can search for these controls in **Admin → Settings**. Values are milliseconds, stored in D1; changing them requires no deployment. A shorter limit reduces waiting but can leave verification incomplete when an external service is slow.

| Setting                                        | Default | Allowed range | Applies to                                                                                                                                                                                                       |
| ---------------------------------------------- | ------: | ------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentEmail.setupPlanTimeoutMs`                |   15000 |    100–120000 | Complete read-only agent-email setup inspection; a deadline returns a partial verification plan.                                                                                                                 |
| `agentEmail.readTimeoutMs`                     |    5000 |     100–30000 | Each Cloudflare/DNS verification read and the admin status request.                                                                                                                                              |
| `agentEmail.signInCodesPerEmailPerHour`        |       5 |         1–100 | Sign-in codes SAM emails to one address per hour. Further requests send nothing                                                                                                                                  |
| `agentEmail.signInCodesPerIpPerHour`           |      20 |       1–1,000 | Sign-in code requests one IP address can make per hour                                                                                                                                                           |
| `agentEmail.signInCodeAttemptsPerEmailPerHour` |      10 |         1–100 | Sign-in code guesses accepted for one address per hour, across all IP addresses                                                                                                                                  |
| `agentEmail.smtpTimeoutMs`                     |   15000 |   1000–120000 | Milliseconds for one SMTP exchange (sign-in codes and alerts on installs that send through `SMTP_HOST` instead of Cloudflare)                                                                                    |
| `performance.githubRequestTimeoutMs`           |    5000 |    100–120000 | Each GitHub discovery HTTP request, including its response body.                                                                                                                                                 |
| `performance.githubInstallationsDeadlineMs`    |   15000 |    100–120000 | Overall GitHub installation discovery route.                                                                                                                                                                     |
| `performance.userAccessTokenLockTimeoutMs`     |   60000 |  10000–120000 | How long one GitHub or GitLab user-token lookup may hold its per-user lock. Past it, the waiting caller gets `503`, and one waiting lookup takes the lock over. Low values risk two token refreshes overlapping. |
| `performance.githubRefreshRateLimitCooldownMs` |   60000 | 60000–3600000 | Wait after a GitHub OAuth refresh is rate limited without a valid provider retry hint. Explicit provider delays take precedence.                                                                                 |
| `performance.providerCatalogTimeoutMs`         |   10000 |    100–120000 | Each provider machine catalog read; an unavailable catalog can use the existing incomplete fallback.                                                                                                             |
| `performance.projectRecentTimeoutMs`           |    3000 |     100–30000 | Optional recent sessions/activity reads requested with `include=recent`; ordinary project detail omits them.                                                                                                     |
| `performance.externalReadTimeoutMs`            |    5000 |    100–120000 | External Analytics Engine, AI Gateway log and Cloudflare log reads.                                                                                                                                              |

GitHub authorization refreshes respect provider rate limits. Installation discovery returns `503 GITHUB_RATE_LIMITED` with a `Retry-After` header while refresh is unavailable. Wait for that interval before trying again; repeatedly refreshing the page cannot bypass it. A newly connected, valid GitHub token remains usable. This wait never grants repository access from stored installation rows (`GitHubUserAccessTokenLock.lookupAccessToken`, verified).

The GitHub route returns `504 GITHUB_TIMEOUT` when its overall deadline expires. Admin agent-email reads return `504 AGENT_EMAIL_TIMEOUT` if configuration, authentication or verification exceeds its deadline. The initial email-settings lookup has a fixed 5000 ms bootstrap ceiling so an unreadable settings store cannot leave the request open. Optional project recent data fails softly to empty arrays, preserving the project response and CLI contract.

### Google Cloud machine catalog

These control the live Google Cloud catalog described in [Google Cloud](/docs/guides/google-cloud/#machine-types-zones-and-prices).

| Setting                                     | Default                                         | Allowed range     | Applies to                                                                                                                                                                                                             |
| ------------------------------------------- | ----------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gcpCatalog.machineTypes`                   | e2-medium; e2, n2d, t2d standard up to 16 vCPUs | 1–100 exact names | Machine types SAM offers from Google Cloud, in every zone that has them. Arm (ARM64) types are skipped.                                                                                                                |
| `gcpCatalog.priceTableTtlMinutes`           | 1440                                            | 60–10080          | How old the stored Google Cloud price list may get before the background step refreshes it.                                                                                                                            |
| `gcpCatalog.priceRetryMinutes`              | 60                                              | 5–1440            | Wait after a failed price refresh before trying again.                                                                                                                                                                 |
| `gcpCatalog.priceMaxPages`                  | 20                                              | 1–200             | Most pages of price data read in one refresh; needing more fails rather than storing a partial list.                                                                                                                   |
| `gcpCatalog.priceRequestTimeoutMs`          | 30000                                           | 1000–120000       | Each request for a page of Google Cloud price data.                                                                                                                                                                    |
| `gcpCatalog.priceRefreshCredentialAttempts` | 3                                               | 1–20              | Credentials tried per refresh, platform first; a retry continues with the next ones.                                                                                                                                   |
| `gcpCatalog.priceRefreshBudgetMs`           | 90000                                           | 10000–240000      | Most time one price refresh may take across every page and credential it tries.                                                                                                                                        |
| `gcpCatalog.apiIssueTtlMinutes`             | 10080                                           | 60–43200          | How long a Google API problem Google reported stays shown on a credential; a successful check clears it.                                                                                                               |
| `gcpCatalog.bootDiskGbPerVcpu`              | 20                                              | 1–256             | GB of boot disk a new Google Cloud node gets per vCPU, used by the catalog, prices and new nodes from the next catalog refresh; running nodes keep their disk.                                                         |
| `gcpCatalog.bootDiskMinGb`                  | 50                                              | 10–4096           | Smallest boot disk, in GB, a new Google Cloud node gets whatever its vCPU count; same refresh rule.                                                                                                                    |
| `gcpWif.poolIndexPageSize`                  | 25                                              | 5–50              | Stored cloud credentials decrypted per step when indexing which workload identity pool each one names (only new or re-saved credentials are indexed).                                                                  |
| `gcpWif.poolIndexBudgetMs`                  | 10000                                           | 1000–25000        | Soft time limit on indexing in one token exchange or credential save: no page starts after it, and the check refuses and asks to retry rather than trust a partial index.                                              |
| `gcpWif.poolIndexUnreadableRetryMinutes`    | 10                                              | 1–1440            | Wait before SAM tries again to read a stored cloud credential it could not decrypt while indexing workload identity pools. Until then it stops other owners from claiming new pools.                                   |
| `gcpWif.poolIndexMaxQueriesPerCheck`        | 500                                             | 6–900             | Most SQL statements one check may issue while indexing (a probe batch per page plus up to two statements per credential; a page shrinks to fit). Past it the check returns a retryable 503 and the next one continues. |

### Infomaniak boot volume

Infomaniak flavors carry a small local root disk (20 GB on the default `a2/a4/a8-…-disk20-perf1` flavors), which devcontainer builds fill. SAM boots every new Infomaniak VM from a Cinder volume of this size instead, created by Nova from the image and deleted with the server (`InfomaniakProvider.createVM`, `packages/providers/src/infomaniak-boot-volume.ts`). The volume uses the project's default Cinder volume type.

| Setting                   | Default | Allowed range | Applies to                                                                                                                                                |
| ------------------------- | ------: | ------------: | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infomaniak.bootVolumeGb` |      80 |       20–4096 | Disk the Infomaniak catalog advertises and new Infomaniak VMs boot from, from the next catalog refresh. Running VMs keep the disk they were created with. |

Nodes created before this change still boot from the flavor's local disk and keep reporting it; SAM does not migrate them. Replace such a node (delete it and let SAM provision a new one) to move it onto a boot volume. A pool candidate published before this change still names 20 GB until its catalog refreshes; SAM creates the volume at the larger of the candidate's disk and this setting, so such a node still gets the configured size.

- It is also the largest boot volume a request may ask for: a node or workspace request with a larger `bootDiskSizeGb` is refused before anything is created, because the node may run on a shared platform credential. Lowering the setting does not affect nodes already recorded with a larger size.
- The volume counts against your Infomaniak block storage quota (volume count and gigabytes).
- It uses the project's default Cinder volume type, which may differ from `INFOMANIAK_VOLUME_TYPE` (used for data volumes): selecting a type needs a newer Nova API version than SAM requests.
- Nova deletes the volume with the server. If a delete ever leaves an unattached volume behind, SAM does not track it (boot volumes carry no SAM labels): look for unattached volumes in the Infomaniak console after a failed node deletion.

### Provider fallback

| Setting                                               | Default | Allowed range | Applies to                                                                                                                                                          |
| ----------------------------------------------------- | ------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operations.provisioningAttemptsPerProviderTier`      | 8       | 1–50          | Most offerings one task tries from one provider source under `fallback-chain` before moving to the pool's next-ranked provider                                      |
| `operations.workspacePlacementMaxRejections`          | 3       | 1–20          | Consecutive times the node a task selected may refuse its final workspace reservation per episode; an owned provisioned node gets one fallback before final failure |
| `operations.workspacePlacementBacklogConflictRetries` | 3       | 1–20          | Times a full-profile task may pick again because its chosen node gained a queued workspace setup before the reservation, counted until one succeeds                 |
| `operations.workspaceBuildQueueTimeoutMinutes`        | 60      | 5–1440        | Minutes a full-profile workspace may wait for its node's build slot before it times out; lightweight setups skip the slot                                           |

See [Provider order](/docs/guides/compute-pools/#provider-order). Each attempt is a create request
to the provider, so this bounds the work one task does before it reaches the next provider.

A refused workspace reservation sends the task back through node selection, about 6 seconds per
cycle, so `operations.workspacePlacementMaxRejections` bounds a node that can never admit the
request to roughly 18 seconds per episode at the default (about 2 minutes at the maximum). An
owned provisioned node gets one fallback to normal placement, for at most twice the configured
refusal budget, plus ordinary provisioning and queue time. Empty rejected nodes enter warm
retention; occupied nodes stay active. The final failure names the refusal reasons, also recorded
in placement diagnostics. Success or a genuinely new wake resets the episode.

A node busy setting up another workspace does not refuse a reservation; a new full-profile
workspace waits in that node's setup queue. A lightweight workspace builds no container image, so
it skips the queue, is not counted in it and carries no queue check. When a full-profile task
chose a node over another one with a longer queue and that node's queue grows before the
reservation, the task picks again. That does not count toward
`operations.workspacePlacementMaxRejections`, never fails the task, and never starts a new machine.
After `operations.workspacePlacementBacklogConflictRetries` such conflicts, the next reservation
skips this check; every capacity check still applies. The conflicts are counted until a reservation
succeeds; a capacity refusal in between neither adds to nor resets that count.

A workspace waiting in a node's setup queue has `operations.workspaceBuildQueueTimeoutMinutes` (60 by
default, about 20 queued setups of 3 minutes) for its setup to start. Once it starts, the setup has
the full workspace-ready timeout (`TASK_RUNNER_WORKSPACE_READY_TIMEOUT_MS`, 30 minutes) from that
moment, so time spent queued never shortens it. Each start, restart or rebuild has its own clock.
Before its setup starts, a workspace gets the larger of the two budgets. A workspace that never
reports its setup start, such as one created directly rather than by a task, keeps that budget for
the whole start: it is a total limit, not evidence that the workspace actually waited in a queue.

### Session and configuration read recovery

`performance.configReadTimeoutMs` defaults to 5,000 ms (range 100–30,000) for shared platform
configuration and each session-read attempt. `performance.authReadAttempts` defaults to 2
(range 1–3). Session verification retries after a timeout or configuration outage. A transient
D1 error can retry the read-only session/user lookup. All recovery attempts share one lookup
budget per request (`services/session-lookup-recovery.ts`), including attempts started after a
timeout. Session creation, refresh and deletion are never retried for D1 errors. A denial is
returned unchanged; exhausted recovery remains a verification error, never a fabricated
signed-out session. The browser retains manual Retry for persistent failures.

The healthy path adds no database reads. With defaults, recovery uses at most two lookups
(up to four SELECTs), including combined transient failures and timeouts. At the maximum
setting it uses three lookups (up to six SELECTs). The existing response-time ceiling is
10 seconds by default and 90 seconds at maximum timeout/attempt settings. D1 cannot cancel an
already-issued query; an expired attempt cannot start another lookup retry
(`services/read-auth-session.ts`).

Before D1 can supply these settings, shared configuration storage reads use the 5,000 ms
bootstrap default. Bootstrap cannot depend on reading its own D1 override. Once settings are
available, the runtime deadline governs legacy platform configuration and session reads.
Pending cache loads expire on deadline; late results cannot republish stale data. No deployment
configuration is required.

## GitHub CI event storage

`events.skipUnsubscribedGitHubCi` defaults to **on** in Operations. In
`ProjectData.admitProjectEvent` (`packages/project-data/src/do/index.ts`), a GitHub
`check_run`, `check_suite`, or `workflow_run` event with no matching active, unexpired
subscription returns `skipped_no_subscriber` with no event receipt or match written.
Other GitHub events, channel publications, lifecycle, schedule, workflow and credential
history retain their existing behavior (`project-events.ts`). Subscriptions do not
backfill earlier CI events: check current GitHub status before and immediately after
subscribing.

The superadmin event inspector no longer lists skipped CI events. Its CI storage
summary shows the effective switch and counts by source/type in the current usage
window (`ProjectEventInspector.tsx`). These counters live only in the object's memory:
they reset on window flush or eviction, and are not a durable traffic history. The
existing `project_data.row_usage` log includes the same bounded admission counters;
overflow is disclosed separately. An empty event list does not establish an absence
of CI traffic.

Turn the switch **off** to retain all future unmatched CI receipts. This does not
recover earlier skipped events. Already stored receipts keep their delivery-key
replay, duplicate count and fingerprint-conflict behavior in either mode. A skipped
event has no delivery-key ledger; a later redelivery is evaluated against the
subscriptions active at that later admission. GitHub trigger execution remains
independent of canonical project-event storage (`routes/github-webhook.ts`).

## Use an OpenAI-compatible model server

Under **AI models**, set `llm.openAICompatible.baseUrl`, the model ID and optional API key.
The endpoint replaces Workers AI chat calls and the SAM agent's model route. Purpose-specific
model settings are available for agents, titles (also used by the
[Project Overview brief](#project-overview-brief)), diagnosis and the Workers AI proxy route.
Private hosts require the separate `allowPrivateNetwork` confirmation; metadata hosts are always
refused. Reset the base URL to restore normal routing. See the
[endpoint configuration reference](/docs/reference/configuration/#openai-compatible-model-endpoint)
for all keys, budgets, proxy availability and accounting limits.

<!-- Verified: services/llm-endpoint-settings.ts, services/llm-chat-target.ts,
     services/platform-capabilities.ts:resolveLlmEndpointCapability. -->

## Guided-login cleanup recovery

`credentialSetup.cleanupRecoveryStepTimeoutMs` (Operations) limits each remote step when a
guided credential-login cleanup is retried by its recovery alarm: D1 repair, sandbox scrub,
sandbox destruction and pool release. The default is 5,000 ms per step (range 1–10,000 ms),
capped by `SANDBOX_EXEC_TIMEOUT_MS`. `credentialSetup.cleanupRecoveryMaxAttempts` sets the
number of recovery work attempts (default 3, range 1–10). Its value is fixed for each cleanup
when recovery first begins; changing it affects future cleanups. Legacy cleanup already in
progress keeps its original cap of three. Waiting for an
already-issued SDK operation does not consume an attempt. Remote waits total
at most 20 seconds per attempt by default (40 seconds at the maximum), plus the existing
bounded settings read. A late successful scrub and a successful destruction may each continue once without spending
another attempt. Including these two bounded continuation passes, the maximum configured
cap allows 480 seconds of remote waits; the default allows 100 seconds. A final bounded
D1/pool reconciliation after proven destruction adds at most 20 seconds (10 seconds by
default), making the conservative episode limits 500 and 110 seconds respectively. Only recovery reads these settings; inline cancellation keeps the
interactive sandbox timeout.

An alarm joining cleanup already owned by an inline cancellation waits at most one
recovery-step timeout. If that owner is still blocked in D1 or pool bookkeeping, the
alarm preserves its ownership and schedules the same immutable uncertainty watchdog.
Settlement wakes recovery sooner when cleanup is still owed; a permanent stall reaches
quarantine without starting duplicate sandbox work or repeatedly polling the blocked RPC.

A deadline stops waiting; it does not cancel an SDK operation. Cleanup cannot record
successful destruction or release its pool slot while earlier sandbox work may still start
the container. D1 status writes run outside the sandbox-flight counter: once the actual
SDK work settles, a stalled status write cannot delay sandbox cleanup. Any subsequent
SDK read rechecks the session lifecycle before starting. Unfinished cleanup remains marked pending. If an isolate dies before that
work's settlement is observed, recovery preserves the uncertainty. After the recovery cap,
the session is quarantined and reported as an operator-visible platform error; a late
settlement does not reset the cap. Pending SDK work has a separate watchdog at the later
of the original session expiry and one interactive timeout plus a capture poll after teardown.
Observed settlement wakes cleanup earlier. A timed-out destruction remains tracked: only its
original successful completion records destruction proof, and recovery waits before another
sandbox operation or pool release. A rejected or nonzero scrub remains retryable until scrub
or destruction succeeds. If an alarm cannot establish a durable next wake while cleanup is
still owed, it fails so Cloudflare can apply its bounded alarm retry policy.

Initial cancellation establishes its recovery alarm before committing a terminal state. If
arming fails, cancellation fails with the session still active and eligible for the existing
sweep. Recovery scrubs a provisioning sandbox after its SDK flight settles because a
background login driver may already have started. A late successful scrub or a successful destruction
can finish its current attempt once; it never reopens quarantined cleanup. Once destruction
is proven, successful D1/pool bookkeeping clears pending cleanup before the failure budget
is checked; failed bookkeeping still spends the bounded budget.

## Library browser uploads

Search for **library.multipart** in **Admin → Settings** to lower the browser file
ceiling or adjust multipart overhead, part/header limits and ingress time. The default
file ceiling is 50 MiB and cannot be raised above that memory-safe ceiling. Existing
`LIBRARY_UPLOAD_MAX_BYTES` overrides may lower it further. Library writes, downloads/previews and agent transfers share a 50 MiB memory budget
per Worker isolate. Small uploads, previews and agent transfers reserve their own size and run together; a transfer that does not fit
receives `429` (or an MCP retry error) naming what holds the budget; retry after the active transfer finishes. A reservation whose request never
finished expires after its hold budget (10 minutes at default timeouts), so it cannot block the isolate indefinitely. HTTP reads hold their reservation through response
consumption/cancellation and use the existing download timeout for their egress deadline. See [Browser Library upload limits](/docs/reference/configuration/#browser-library-upload-limits)
for defaults and throughput.

### Task submission during a database interruption

If project authorization hits a temporary database error, SAM retries that read before
creating task work. If it cannot recover, submission returns `503` with `Retry-After`;
wait that many seconds before trying again. Permission denials and other database
errors fail immediately.

Under **Operations**, `operations.taskSubmitAuthorizationAttempts` sets the total
attempts per authorization check (default 3, allowed 1–10; 1 disables retries).
`operations.taskSubmitAuthorizationRetryWindowMs` bounds the retries (default 1,000 ms,
allowed 1–5,000 ms). These controls apply to both authorization checks on a web submit
and the shared check used by connector callers. SAM reads these settings only after
a transient failure; an unavailable settings store also produces a retryable response.
The settings lookup has a separate 5-second deadline. Across both web checks the
maximum extra wait is 12 seconds with defaults or 20 seconds at the largest override.
Task insertion, session creation, and runner start are never replayed by this retry.
