---
title: AI Agents
description: Configure and use AI coding agents in SAM — Claude Code, OpenAI Codex, Gemini CLI, Google Antigravity, Mistral Vibe, OpenCode, and Amp.
---

SAM supports seven AI coding agents. You connect the ones you want to use, then choose which to run for a given chat by selecting an **agent profile**.

If a project has no profiles and you have connected exactly one agent, choose
**Start chatting with &lt;agent&gt;** in project chat or the Overview task box. That click
creates one **&lt;agent&gt; Chat** profile; opening the page creates nothing. The profile
uses Instant where this installation supports it, and a Cloud VM otherwise.
Choose **Customize** to open the profile wizard instead. With several connected
agents, use the wizard to choose one.

## Supported Agents

### Claude Code

| Property          | Value                                                            |
| ----------------- | ---------------------------------------------------------------- |
| **Provider**      | Anthropic                                                        |
| **API Key**       | `ANTHROPIC_API_KEY`                                              |
| **OAuth Support** | Yes (Claude Max/Pro subscriptions)                               |
| **Get a Key**     | [Anthropic Console](https://console.anthropic.com/settings/keys) |

Claude Code supports two authentication methods: an **API key** (pay-per-use) or your **Claude Max/Pro subscription**. To use a subscription, choose **Connect with Claude Code** for the [guided sign-in](#connecting-a-subscription-with-guided-sign-in) — SAM opens a Claude sign-in page, then you paste Claude's browser-displayed `code#state` value back into SAM, so you never run `claude setup-token` or paste a token by hand. Pasting a `claude setup-token` value manually is still available as a fallback.

### OpenAI Codex

| Property          | Value                                                   |
| ----------------- | ------------------------------------------------------- |
| **Provider**      | OpenAI                                                  |
| **API Key**       | `OPENAI_API_KEY`                                        |
| **OAuth Support** | Yes (via `~/.codex/auth.json`)                          |
| **Get a Key**     | [OpenAI Platform](https://platform.openai.com/api-keys) |

For a ChatGPT subscription, choose **Connect with Codex** for the [guided
sign-in](#connecting-a-subscription-with-guided-sign-in). SAM opens an OpenAI
sign-in page and shows a copyable one-time code; no terminal interaction or
manual `~/.codex/auth.json` paste is required. Pasting `auth.json` manually is
still available as a fallback.

SAM turns off Codex's built-in apps (ChatGPT connectors) and plugins, so a Codex
session only has the tools and skills that SAM, your project, and your profile
give it. SAM sets the `apps`, `plugins`, and `remote_plugin` features to `false`
in the workspace's `~/.codex/config.toml`, inside a block marked
`# BEGIN SAM MANAGED FEATURES` and `# END SAM MANAGED FEATURES`. SAM rewrites its
marked blocks every time the agent starts, so edits inside them are lost. To turn
a feature back on, replace that whole block with your own `[features]` table, for
example `[features]` followed by `apps = true`. SAM keeps any value you set there
and adds its defaults for the features you leave out.

Hooks your repository defines for Codex (in `.codex/config.toml` or
`.codex/hooks.json`) run in SAM sessions, as Claude Code runs the hooks in
`.claude/settings.json`. The session's working directory is a trusted Codex
project, so Codex also reads the repository's `.codex/config.toml` (MCP servers
and features included) and its command rules. Codex normally waits for someone
to review each hook, which nobody can do in a SAM session, so SAM skips that
review when it starts the agent; this also covers hooks in the workspace's
`~/.codex`. SAM's own sandbox, approval and model settings still take
precedence, and Codex ignores provider and base-URL settings in a repository.
Hooks run with the session's credentials, whoever wrote them, so review changes
to `.codex/` like any other code you let the agent run.

### Gemini CLI

| Property      | Value                                                  |
| ------------- | ------------------------------------------------------ |
| **Provider**  | Google                                                 |
| **API Key**   | `GEMINI_API_KEY`                                       |
| **Get a Key** | [Google AI Studio](https://aistudio.google.com/apikey) |

### Google Antigravity

| Property          | Value                                                  |
| ----------------- | ------------------------------------------------------ |
| **Provider**      | Google                                                 |
| **API Key**       | `GEMINI_API_KEY` (a Gemini Developer API key)          |
| **OAuth Support** | No                                                     |
| **Get a Key**     | [Google AI Studio](https://aistudio.google.com/apikey) |

SAM runs Google's Antigravity ACP server, version 1.4.5, and signs it in with your Gemini API key. Only Gemini models are available: Antigravity offers its Claude and GPT models only to ACP clients it recognizes by name, and SAM is not one of them yet.

SAM downloads the release from Google when a workspace or Instant session first starts Antigravity and checks its SHA-256 digest. The download is about 320 MB and unpacks to about 1 GB, so the first start takes longer than for other agents. It runs on Linux x86_64 and arm64 devcontainers with glibc, and on [your own Mac](/docs/guides/own-machines/); Alpine (musl) images are not supported.

This release writes a `skills/system/run-workflow/SKILL.md` file into the repository when a session starts, so SAM turns off the tool that does it.

Antigravity does not support live steering: a message sent with **Steer** while it is working is sent as the next message when the turn ends. Google may answer "This model is currently experiencing high demand" for a busy model; pick another Gemini model in the profile if that happens.

### Mistral Vibe

| Property      | Value                                                  |
| ------------- | ------------------------------------------------------ |
| **Provider**  | Mistral                                                |
| **API Key**   | `MISTRAL_API_KEY`                                      |
| **Get a Key** | [Mistral Console](https://console.mistral.ai/api-keys) |

Mistral Vibe is installed via `uv` (Python package manager) and requires Python 3.12.

### OpenCode

SAM installs OpenCode `2.2.5-sam-s1` (v2.2.5 with SAM's live-steering patch, built from source and published as SAM GitHub release binaries) with SHA-256 verification, including Linux x64 and arm64 on glibc and musl. VM devcontainers and Instant sessions use the same installer. ACP runs a private server for each agent process; session data stays in OpenCode’s XDG data directory and is included in sleep/wake snapshots. Custom OpenAI-compatible providers use OpenCode’s bundled implementation and do not need a separate npm dependency install.

| Property                       | Value                                                |
| ------------------------------ | ---------------------------------------------------- |
| **Provider**                   | OpenCode (SST)                                       |
| **Default Inference Provider** | OpenCode Zen                                         |
| **Other Inference Providers**  | OpenCode Go, Custom (any OpenAI-compatible endpoint) |
| **API Key**                    | `OPENCODE_API_KEY` for OpenCode Zen and OpenCode Go  |
| **Get a Key**                  | [OpenCode auth](https://opencode.ai/auth)            |

OpenCode defaults to OpenCode Zen. SAM loads the Zen and Go model dropdowns from Models.dev through its authenticated model-catalog API, with a static fallback if that upstream catalog is unavailable. Select OpenCode Go in agent settings to use Go-only models such as `opencode-go/kimi-k3.1-pro`. Select **Custom** to point OpenCode at any OpenAI-compatible endpoint with its own base URL and API key, such as a model server you host yourself (`OPENCODE_PROVIDERS` in `packages/shared/src/types/agent-settings.ts`).

### Amp

| Property          | Value                                        |
| ----------------- | -------------------------------------------- |
| **Provider**      | Sourcegraph                                  |
| **API Key**       | `AMP_API_KEY`                                |
| **OAuth Support** | No                                           |
| **Get a Key**     | [Amp settings](https://ampcode.com/settings) |

Amp requires an Amp API key and may require paid Amp credits.

## Connecting Agent Accounts

An agent needs an account to run on: your subscription (Claude Max or Pro, a ChatGPT plan) or an API
key. Your agent accounts live in **Settings → Agents**, under **Agent accounts**. You can connect
several accounts for the same agent, such as a work subscription, a personal one and a client's API
key, and choose which one each project or profile uses.

To connect an account:

1. Go to **Settings → Agents** and click **Connect account**.
2. Pick the agent.
3. Connect it. For a Claude Code or Codex subscription, keep the subscription option and sign in from
   your browser ([guided sign-in](#connecting-a-subscription-with-guided-sign-in), next). Otherwise
   paste an API key; OpenCode uses an OpenCode Zen or Go key. Your credentials are encrypted at rest.
4. Name the account (for example, Work or Personal) so you can tell it apart later, or **Skip**.

The account you connect becomes your default for that agent. If you already had a default, it stays
connected and moves to **Unattached** (or stays under **Pinned** if projects or profiles use it). To connect an account for one project only, without changing
your default, start from the project instead (see
[Using another account in one project](#using-another-account-in-one-project)).

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/accounts-agents-mobile.png" />
  <img src="/images/docs/accounts-agents.png" alt="Settings, Agents, Agent accounts. The Claude Code row is expanded: a coverage bar reads Work Max plan 3, Acme client key 1, 1 unattached. Below it are three lanes. Default holds Work Max plan, used by 3 of 4 projects. Pinned holds Acme client key, pinned to Acme client portal, with Add project. Unattached holds Personal Pro plan, connected but nothing uses it, with Use in a project, Make default and Remove buttons. OpenAI Codex and OpenCode rows are collapsed, and Gemini CLI, Mistral Vibe and Amp are listed as not connected." loading="lazy" />
</picture>

Each agent has one row. Its coverage bar shows how many of your projects use each account, and
**By project** switches to a table of your projects instead. Expand a row to see its accounts in three
lanes:

- **Default**: used by every project that hasn't pinned an account.
- **Pinned**: used only by the projects (or [profiles](#using-another-account-for-one-profile)) you
  choose.
- **Unattached**: connected, but nothing uses it.

Agents you haven't connected are listed after **Not connected:**; select one to connect it. (On a
project's **Accounts** tab, the same list connects the agent for that project only.)

SAM picks the account for a run in this order, most specific first (`explainResolution` in
`packages/shared/src/composable-credentials/resolver.ts`):

1. The account you chose for this chat ([Using another account for one chat](#using-another-account-for-one-chat)).
1. Your account for this profile.
1. Your account for this project.
1. Your default account for the agent.
1. SAM's platform account, where the agent has one.

Pins are per person. Yours change which of your accounts runs your work; they never change a
teammate's.

### Choosing settings for a dispatched task (prototype)

An agent can call `workspace_read` with method `accounts` to see your accounts, their latest
recorded usage windows, and the profiles attached to each. It can choose an account for one
child task with `dispatch_task.agentConfigurationId`, and choose `model`, `effort` or
`systemPromptAppend` independently of a profile. These settings apply to that run. Other
children keep their own profile and default account selection, so one child's choice does not
force every child onto the same account. VM retry keeps the chosen account unless explicitly
replaced. Instant retry is unsupported; dispatch a new Instant task instead. See the [API reference](/docs/reference/api/#mcp-orchestration) for supported fields
and prototype limits (`resolveDispatchRunSettings` and `validateRunAgentConfiguration` in
`apps/api/src/services/`).

The list contains only accounts belonging to the person who launched the agent. A paused or
unusable named account stops the dispatch with an explanation; SAM does not silently choose
another. The agent can inspect the resulting task's `run` details to check its started model,
effort and account. Usage windows are recorded observations, so they may lag the provider.

## Connecting a subscription with guided sign-in

If you pay for **Claude Max/Pro** or a **ChatGPT** plan, you can connect that subscription instead of
an API key, without leaving the browser or touching a terminal. This is the recommended way to use
Claude Code or OpenAI Codex on a subscription.

1. Go to **Settings → Agents**, click **Connect account**, and pick Claude Code or OpenAI Codex. To
   connect only for one project, open the project's **Settings → Accounts**, select **Use another
   account here** on the agent, and then **Connect a new account** if the picker lists accounts you
   already have.
2. Keep the subscription method (**Claude subscription** or **ChatGPT sign-in**), which is selected
   by default, and click **Connect with Claude Code** or **Connect with Codex**.
3. Click **Open Claude sign-in** or **Open OpenAI sign-in** and approve access on the provider's page.
   For Codex, enter the short code SAM displays when the provider asks. For Claude Code, copy the
   `code#state` value Claude displays, return to SAM, paste the complete value into the dialog, and
   click **Continue sign-in**.
4. Leave the SAM window open; it updates on its own. When the provider confirms, your subscription
   credential is saved, encrypted at rest. Name the account, or **Skip**.

![The guided sign-in dialog for Claude Code. It says "This account will be saved as your personal default." and "Waiting for sign-in", with an "Open Claude sign-in" button, a field labelled "Paste the code Claude shows you" with the placeholder code#state, a disabled "Continue sign-in" button, and a note that the window updates automatically. No terminal is shown.](/images/docs/agent-guided-login.png)

A few things worth knowing:

- **No terminal, no file paste.** The old flow asked you to run `claude setup-token` or paste
  `~/.codex/auth.json`. Those still work as a manual fallback (in the same panel), but the guided flow
  removes them from the happy path.
- **Your chosen scope.** The dialog says where the account goes. From personal settings it reads
  **This account will be saved as your personal default.** From a project it reads **This account will
  be saved for this project. Your personal default stays unchanged.**
- **Availability.** Guided sign-in is available on deployments running Cloudflare Containers (SAM's default
  runtime). If the button isn't shown, use the manual
  API key or token fields in the same panel.

If Claude sign-in fails, the dialog says why and offers **Try again**, which starts a fresh attempt.
The common messages:

| Message                                                          | What to do                                                                     |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **The pasted code was incomplete.**                              | Copy the whole code Claude shows (it has a `#` in the middle), then try again. |
| **That code belongs to a different sign-in attempt.**            | Paste the code from the Claude page this attempt opened, not an older tab.     |
| **Claude rejected the verification code.**                       | Try again and use a fresh code.                                                |
| **Claude sign-in did not complete in time.**                     | Try again, and paste the code soon after Claude shows it.                      |
| **The sign-in sandbox hit a network error talking to Claude.**   | Wait a moment, then try again.                                                 |
| **The Claude sign-in process stopped before returning a token.** | Try again. If it keeps happening, report it.                                   |

For both Claude Code and Codex, **… sign-in is unavailable right now: the sign-in sandbox could not
start** means the container runtime refused to start the sign-in sandbox (for example, its image is
missing). Retrying will not help until an administrator fixes it; use the manual API key or token
fields in the same panel meanwhile.

When reporting a failure, include the message and approximate time; never share the code or token.

## Managing agent accounts

### Common account tasks

**Use a client's account in one project, and your own everywhere else.** Keep your own account as
the default. Open the client project's **Settings → Accounts**, select **Use another account here** on
the agent, and pick the client's account with **Use here**, or **Connect a new account** to add it.
Your other projects keep your default.

**Switch your default account.** In **Settings → Agents**, choose **Make default** on the account you
want, from its card's **⋯** menu or the button on an unattached card. The confirmation says how
many projects switch. Projects pinned to another account keep it, and the old default stays
connected.

![The Make default confirmation. It reads "Make Personal Pro plan your default?" and "3 projects using Work Max plan will switch to Personal Pro plan, and so will new projects. Projects pinned to an account keep it. Work Max plan stays connected." with Cancel and Make default buttons.](/images/docs/accounts-make-default.png)

**Run one profile on a different account.** For example, run _Opus deep work_ on your Claude Max
account and everything else on a cheaper key: see
[Using another account for one profile](#using-another-account-for-one-profile).

**Point several projects at one account.** On the account's card in **Settings → Agents**, choose
**Use in projects…** (on an unattached card, **Use in a project**; on a pinned card, **Add project**),
check the projects, and save. One account can be pinned to any number of projects. Unchecking a
project moves it back to your default.

**Refresh an expired sign-in or key on your default.** Choose **Replace…** on your default (or **Replace your …
default** under the lanes), and sign in again or paste the new key. This connects a new account and
makes it your default; the old one moves to **Unattached** (or **Pinned**, if projects or profiles still
use it), where you can **Remove** it once nothing does. Projects
pinned to the old account, and profiles that use it, keep using it: move them with **Use in
projects…** and **Use in profiles…** on the new card, or replace the pinned account from the project's
**Accounts** tab. A chat that's already running picks up the new account only when its agent starts
again (see [The agent or a tool can't sign in](/docs/guides/session-troubleshooting/#the-agent-or-a-tool-cant-sign-in)).
Until then it keeps renewing the sign-in it started with: a Codex chat on a pinned account renews, and
is billed to, that pinned account, never your default.

**Refresh a pinned account, such as a client's key.** Don't use **Connect account** in **Settings →
Agents** for this: that would make the new key your default. Instead, open one of the projects it is
pinned to, go to **Settings → Accounts → Use a different account here → Connect a new account**, and
connect the new key there. Then, on the new card in **Settings → Agents**, use **Use in projects…** and
**Use in profiles…** to move the account's other projects and profiles, and **Remove** the old card
once it shows under **Unattached**.

**Work in a teammate's project.** Your work there runs on your own accounts: your default, or one you
pin in that project's **Accounts** tab. Any member can pin their own account there, and it never
changes which account a teammate's work uses. A chat a teammate
[shares with you](/docs/guides/collaboration/#work-together-in-a-chat) is different: it runs on their
accounts.

Changing your default, or which account a project or profile uses, while a task is
[waiting for a provider limit reset](/docs/guides/session-troubleshooting/#waiting-for-a-provider-limit-reset)
stops that task with **Blocked: selected provider credential changed**, so it never carries on
silently on a different account.

### Account card actions

| Action                       | Where                                     | What it does                                                                                                                                                                                                                                                            |
| ---------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Make default**             | **⋯** menu; button on unattached cards    | Makes this account your default. Pinned projects keep theirs.                                                                                                                                                                                                           |
| **Rename**                   | **⋯** menu                                | Changes the name you see.                                                                                                                                                                                                                                               |
| **Use in projects…**         | **⋯** menu on pinned and unattached cards | Pins this account to the projects you check; unchecked projects go back to your default.                                                                                                                                                                                |
| **Use in profiles…**         | **⋯** menu on any active account          | Makes the profiles you check run on this account, grouped by project. Only your own runs change.                                                                                                                                                                        |
| **Replace…**                 | **⋯** menu on your default                | Connects a new account as your default. The old one moves to **Unattached**, or stays under **Pinned** if projects or profiles use it.                                                                                                                                  |
| **Disconnect**               | **⋯** menu on your default                | Deletes the account (it is kept only while a project or profile still uses it). Unpinned projects use an earlier saved credential for that agent if there is one; otherwise connect a new account. To keep the account, choose **Make default** on another one instead. |
| **Use default in** _project_ | **⋯** menu on a pinned account            | Moves that project back to your default.                                                                                                                                                                                                                                |
| **Manage in Advanced**       | **⋯** menu, some account types            | Shown instead of **Disconnect** for accounts such as an OpenAI-compatible endpoint, which you manage in **Settings → Advanced**.                                                                                                                                        |
| **Remove**                   | Unattached cards                          | Deletes an account nothing uses. An account that only profiles use counts as in use and shows under **Pinned**.                                                                                                                                                         |

**Make default**, **Use in projects…** and **Use in profiles…** are for agent accounts only. For cloud
accounts in **Settings → Infrastructure**, connect a new account to change your default, and use the
project's **Accounts** tab to give a project its own cloud account.

### Pausing an account

You can pause an account without removing it: in **Settings → Advanced**, select **Deactivate** on its
credential (or on one project's attachment, to pause only that pin). Resume it there with
**Activate**. The account cards link to **Advanced** when something is paused.

A project or profile pinned to a paused account doesn't fall back to another one; it **stops**: the
project's **Accounts** tab says **Can't run — its pinned account is paused**, the profile's **Account**
section reads **Needs attention: … (paused)** (expanded, it says **Stops:**), and a chat started there
shows **Agent connection missing**. That way your work never runs on an account you didn't choose.
Resume the account, or pick **Use my default** (project) or **Use my usual account** (profile).

Pausing your **default** works differently: SAM skips it, so your projects without a pin use SAM's
platform account where the agent has one. Pausing isn't a reliable way to stop using your default,
though: where there is no platform account, runs can still use the paused key. To stop using it,
choose **Make default** on another account, or **Disconnect** it. Paused accounts can't be made the
default or pinned anywhere new.

### Using another account in one project

A project's **Accounts** tab (in its settings) shows, for each agent, whether the project uses
**your default** or an account pinned to that project.

1. Open the project's **Settings → Accounts** and expand the agent.
2. Select **Use another account here** (it reads **Use a different account here** once the project
   has a pin).
3. Pick one of the accounts you already connected and select **Use here**, or select **Connect a new
   account** to connect one now, with guided sign-in or a key. A new account connected here is pinned
   only to this project; your default stays the same.

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/accounts-project-picker-mobile.png" />
  <img src="/images/docs/accounts-project-picker.png" alt="Project settings, Accounts, the Claude Code row for the Labs project. It says Your default, with two choices: Use my default (Work Max plan, follows your settings) and Use another account here. The picker below lists Acme client key (API key, pinned in Acme client portal) and Personal Pro plan (subscription, not used by any project), each with Use here, and a Connect a new account link. Both choice tiles are highlighted while the picker is open." loading="lazy" />
</picture>

Opening the picker highlights both choices; the project stays on your default until you select
**Use here**. The picker lists your accounts for that agent except your default, the current pin and paused
accounts. The same account can stay pinned to other projects. **Use my default** removes the pin. A
pin is yours alone: it changes which of your accounts runs your work in the project, never another
member's, so any member can set one. On the project's **Agents** tab, each
agent card shows which account it uses, with a **Manage in Accounts** link. When some of your
profiles run on their own account in this project, the Accounts tab lists them under the agent.

### Using another account for one profile

You can also choose which of your accounts a profile runs on, for example "when I run _Opus deep
work_, use my Claude Max account".

1. Open the project's **Profiles** page and edit the profile. (A new profile gets this section after
   its first save.)
2. Expand **Account** and pick one of your accounts for the profile's agent, or **Use my usual
   account** to follow your project pin or default.

The choice saves as soon as you pick it, separately from **Save Changes**. Paused accounts are listed but can't be picked.
From **Settings → Agents**, **Use in profiles…** on an account card does the same for many profiles at
once.

![The Account section of the profile editor. It reads "Which Claude Code account this profile runs on when you use it. Saved as soon as you pick it, separately from Save Changes." with an "Only you see this" badge. Radio options: Use my usual account (right now Work Max plan), Work Max plan (your default), Acme client key, and Personal Pro plan, which is selected. Below: "Other members pick their own account for this profile. Yours never runs their work." and "Runs Claude Code on Personal Pro plan." with a "How SAM picks the account" disclosure.](/images/docs/accounts-profile-account.png)

The choice is private. In a shared project, each member picks their own account for the same profile,
and the editor marks the section **Only you see this**. For one of your own global profiles, the
choice applies in every project.

A profile choice applies only when the run starts the profile's agent. If a skill switches a run to
another agent, that run uses the other agent's usual account, and the editor warns about it. A choice
whose account is paused stops the run rather than switching to another account (see
[Pausing an account](#pausing-an-account)). The editor's **Account** section shows one line, **Runs
Claude Code on …**, with **How SAM picks the account** behind it. The breakdown opens on its own when a
choice is skipped or stops the run, or when no account is available. A chat's session details show
the account its agent ran on and which step chose it. Other members see only the step, not your
account's name. The details' **Configuration** section shows what the agent actually runs with after
every override (profile, skill, project default, your agent settings): its **Model**, **Effort**,
**Permissions**, OpenCode **Provider** and **Skill**. Codex always runs with full access and never
asks, whatever permission mode is set, and the section says so. A skill that is not shared with the
project shows its name only to you. When a member leaves a project, their choices on its profiles are removed.

### Using another account for one chat

You don't need a profile per account. When you start a chat, the **To** row shows which account it
will run on, for example **on Sam Support**, once you have more than one account for the chat's
agent. Select it to pick another of your accounts for this chat only. The list shows only accounts
for that agent, each with how much is left of every limit, and marks the profile's own account.
The profile keeps its account; the choice is cleared after you send.

The chosen account is stored with the run (`tasks.agent_configuration_id`) and checked before it
starts (`validateRunAgentConfiguration` in `apps/api/src/services/run-agent-configuration.ts`): it
must be one of your own active accounts for the agent the chat runs. Every place that picks the
run's account uses it first, so the agent, usage-limit holds, the AI proxy and token refreshes all
use the same account, and a chat that sleeps and wakes keeps it. If the account is paused or removed
after the chat starts, the run stops rather than switching to another account. Session details show
**chosen for this chat** as the step that picked it.

The same choice is offered when the account you're about to use is nearly out (see
[Usage Limits](#usage-limits)).

### Agent defaults

Under **Settings → Agents → Agent settings**, each agent you can run has one card: **Model**,
**Permissions** (see [Permission mode](#permission-mode)), **Billing** (Claude Code and Codex only;
see [AI Provider Modes](#ai-provider-modes)), and, for OpenCode, the **OpenCode provider** (Zen, Go, or
custom). Defaults belong to the agent, not to an account: they apply whichever account a project
uses, and project profiles can override them.

## Usage Limits

A subscription only lets you use so much in a stretch of time — Claude Max has a five-hour and a
weekly limit, for example. SAM shows how much of each limit your agents have used, so you can see one
coming before an agent stops on it.

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/credential-usage-limits-mobile.png" />
  <img src="/images/docs/credential-usage-limits.png" alt="The usage details dialog opened from a chat's usage chip. It is titled with the account's name, &quot;Personal Max&quot;, under a small &quot;Claude usage&quot; label, then &quot;Your account · Claude Code · sampled 4m ago&quot;, with an amber Warning badge, and lists two limits with progress bars: &quot;5h&quot; at 78% used in amber, resetting in about two hours, and &quot;Week&quot; at 31% used in green, resetting in about three days. A note at the bottom says the values are the latest samples SAM saw, not a live quote from the provider." loading="lazy" />
</picture>

- **In a chat**, a small chip under the chat's title shows the credential that chat's agent uses —
  for example `Claude 78% · 31%`: the two shortest limits, shortest first, without their labels,
  and `+N` for any more (hover or use a screen reader for `Claude · 5h 78% · Week 31%`). It adds `rejected` while the
  provider is turning prompts away. Select it to see every limit, how
  much of it is used, and when it resets. The dialog is titled with the account's name from
  Settings, so you can tell which subscription it is; an account you didn't add (a project's or the
  platform's) is labelled by whose it is instead. It appears once SAM has a reading (for Claude Code, after
  a few model calls); credentials that report nothing (see the list below) never show one.
- **In Settings → Agents**, each account card shows the same chip once an agent has used that
  account. The raw credential list in **Settings → Advanced** shows it too.
- **On a project's Profiles page**, each profile shows a short line of how much of each limit its
  account has **left** (its own pin, the project's account, or your default), for example
  `● 5h 28%  Wk 69%  Opus 12%`. A number turns amber at half or less and red below a quarter.
  Select it for the same details dialog. **Most room** sorts the profiles by how much is left on the
  limit that will stop each one first, which helps pick the agent to use next.
- **When you start a new chat**, each profile's icon in the cards, the profile list and **To** has a
  ring (`ProfileUsageAvatar.tsx`). Its arc is how much is left of the account's 5-hour limit, and its
  colour is the week: green while more than half the week is left, amber down to a quarter, red
  below. An empty arc still shows a dot. A used-up week empties the arc, and an account with only a
  weekly limit (some ChatGPT plans) draws the week instead. Words appear only once a limit is at half
  or less, the 5-hour one first, for example `5h 12% left · resets 52m · Week 31% left · resets 3d`,
  or `5h used up · back in 2h 10m`. **No account connected** shows when the profile's agent has no
  account to run on, and for example **Work Claude paused** when its account is
  [paused](#pausing-an-account). The profile list also shows each limit as a small labelled bar,
  in percent left. Used-up profiles move to a folded **Out for now** section at the end of the list.
  If the account the chat will run on is under a quarter on a limit, or out, a line above the message
  box names the limit (for example **Weekly limit · 6% left on Personal Pro · resets in 2d 4h**) and
  offers your account with the most room for the same agent (**Run on Work Max**, with its limits).
  Choosing it changes only this chat's account, and a line then says **This chat runs on Work Max
  instead of Personal Pro**, with an undo. A skill or chat option that changes the agent clears the
  choice, because the chat would then run a different agent.
  Mind which way a number counts: the chip in a chat and on the account cards shows how much is
  **used** (`78%` means a fifth is left), while the Profiles page and the new-chat picker show how much
  is **left** and say so.

- **Agents** can read the same numbers with the `workspace_read` tool (`method: "credential_limits"`), so an agent
  coordinating others can pause before a limit and schedule itself to wake after the reset.

The **Usage** tab in Settings is different: it shows SAM's own AI-proxy and compute usage, not your
provider's limits.

The chip's colour shows the most serious state among the limits, and the dialog names it: **OK**,
**Warning** (from 75%, or earlier if the provider warns), **Critical** (from 90%), or **Limit
reached** (the provider is refusing requests). For your own subscription the percentages cover your
whole account with that provider, so they include use outside SAM; a **Platform account**'s
numbers are SAM's shared limits.

SAM only learns a limit's usage while an agent runs on that account. Once a limit's reset time has
passed and no agent has run since, the old reading no longer applies: SAM shows that limit at **0%**
and **OK**, marked **↻** in the usage line and **reset 2h ago · no sample since** in the dialog, until
the next reading arrives. OpenCode's rolling limit only frees its oldest usage at that time, so it
shows as unknown (**—**) instead of 0% until the next reading. The `workspace_read` tool's `credential_limits` method reports the same 0% and OK, with the reset time and a note that no
reading has arrived since.

When a limit is nearly used up, wait for the reset time shown in the dialog, or start new work with a
profile for a different agent (Codex instead of Claude Code, say).

If Claude Code or Codex hits its plan's limit in the middle of work, or a provider's rate limit says
when it resets, on your own subscription or key (or a project credential), **SAM waits for the reset
and then carries on by itself.** The chat shows a message such as
**Waiting for provider limit reset at 14:00 UTC (2026-10-21).** and rests, usually asleep; just after
the reset SAM wakes it and tells the agent to continue where it left off. It never switches to
another model, profile, or credential to get around the limit. Any other limit, such as one another
agent reports without a reset time, still ends the work as in the **SAM** provider mode below: reply
in the same chat after the reset. See
[Waiting for a provider limit reset](/docs/guides/session-troubleshooting/#waiting-for-a-provider-limit-reset),
including what **Blocked** means.

In the **SAM** provider mode a limit still ends the work: a **Task** fails but SAM keeps its
workspace (see [When a task fails](/docs/guides/session-troubleshooting/#when-a-task-fails)), and a
**Chat** stops with the provider's error. Reply in the same chat after the reset to carry on; your
reply wakes it with the same agent, model, and permission mode it started with (for chats started
since 7 October 2026; see [After a chat wakes from sleep](#after-a-chat-wakes-from-sleep)).

The numbers are the last reading SAM took while an agent was using that credential, not live figures
from the provider. A credential nobody has used for a while keeps its last reading for up to 30 days,
and the dialog says how old it is.

Which credentials report limits:

- **Claude Code with a Claude Pro/Max subscription:** the five-hour and weekly limits, plus the weekly
  Opus or Sonnet limit when that one is closest to running out. Claude Code sends its first reading
  only after a few model calls, so a chat that ends after one short reply may not show a chip yet.
- **Codex with a ChatGPT plan:** the plan's limits — often five-hour and weekly, sometimes weekly
  only.
- **OpenCode with an OpenCode Go key:** rolling, weekly, and monthly.
- **Claude Code or Codex in the SAM provider mode:** the request and token rate limits the model
  provider reports, shown as **Platform account**.

OpenCode Zen bills from a credit balance that only the OpenCode console shows, so Zen has no chip;
OpenCode's agent settings link to the console instead. API keys used directly, and the other agents,
report no limits. SAM reads these numbers from what the agents and providers report while they work,
plus OpenCode's Go usage endpoint; it doesn't call Anthropic's or OpenAI's undocumented account-usage
pages.

## AI Provider Modes

Each agent runs in one of three provider modes, which control where LLM traffic goes and who pays for it:

| Mode        | What it uses                                                                     |
| ----------- | -------------------------------------------------------------------------------- |
| **API key** | Your own provider API key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.)          |
| **OAuth**   | A token from your provider subscription (for example Claude Max/Pro)             |
| **SAM**     | The platform's managed AI proxy, with billing and budget handled by SAM (opt-in) |

Connecting an account with an API key or a subscription sets which of the first two you use. For Claude Code and Codex, **Billing** in **Settings → Agents → Agent settings** can pick one explicitly: **Automatic — your connected account**, **Your API key**, **Your subscription**, or **SAM platform**. The **SAM** platform proxy is never selected automatically — you have to opt in.

In **SAM** mode the proxy serves the models in the platform catalog, which an operator can narrow, and an administrator can limit your account to certain model tiers (low-cost, standard, premium). A model outside either is refused with an error naming the model and what you can use; your own API keys and subscriptions are not affected. A Claude Code profile that names no model runs Claude Sonnet 5.6 (an operator can change this with `AI_PROXY_DEFAULT_ANTHROPIC_MODEL`).

On a rented VM, an agent in **SAM** mode needs a devcontainer with its own network. If yours uses the VM's network (`--network=host` in `runArgs`, or `network_mode: host` in its compose file), the agent does not start and the chat says what to change: give the devcontainer its own network, or pick your own key or subscription for that agent.

## Agent Profiles

An **agent profile** bundles a connected agent, a model, and settings into a reusable configuration. Profiles are how you choose what runs: pick one when you start a chat ([see below](#choosing-a-profile-for-a-new-chat)), or attach one to a [trigger](/docs/guides/webhook-triggers/) for automated work. Create and manage profiles under a project's **Profiles** page.

The **Profiles** page lists each profile with what it runs (model, effort, chat or task mode,
permission mode), what it asks for (its vCPU and memory request, a legacy VM size, **Instant
container**, or **Default resources**), and the [usage](#usage-limits) of the account it runs on. On
a computer these are columns of a table; on a phone each profile takes three short lines. Select a
profile's name to edit it, or use its **⋯** menu to edit or delete it.

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/profiles-page-mobile.png 2x" />
  <img
    src="/images/docs/profiles-page.png"
    alt="A project's Agent Profiles page with Name and Most room sort buttons and a table of six profiles. Each row shows the model and effort, the resources it asks for (Default resources, Medium VM, 4 vCPU · 7.5 GB, or Instant container) and a strip of how much is left on its account: Backend Builder has 6% of its 5-hour window left in red and 54% of its week; Careful Builder 28%, 12% of its Opus limit and 69%; Code Reviewer's 5-hour window is back to 100% with a reset arrow. OpenCode Explorer reads No account connected."
  />
</picture>

In a [shared project](/docs/guides/collaboration/), agent profiles (and skills, environment variables, secrets, and files) are project-scoped resources — any member can use profiles another member created. LLM cost follows the running member's own accounts: their choice for the profile, their project pin, or their default. Shared team accounts on profiles are not available yet.

When work starts, the agent is resolved in this order:

1. The skill you picked, if it sets an agent (a skill can leave the agent empty, and then the profile's runs)
2. The profile you selected (or the trigger's profile)
3. The project's default agent: **Project Settings → Agents → Default Agent Type**. The project
   setup wizard sets it to the agent you chose for tasks, or for conversations if you skipped the
   task step. Select the chosen card again to clear it.
4. The platform default (`DEFAULT_TASK_AGENT_TYPE`, `opencode` in the checked-in Worker config)

:::caution[Skills saved before 21 October 2026 can still choose the agent]
Until 21 October 2026 (v2026.10.22 on a self-hosted instance), SAM saved the platform default agent,
usually OpenCode, on every skill created from the **Skills** page. Those skills still replace the
profile's agent while keeping its model, so a Claude profile used with one can run as OpenCode. The
**Skills** page doesn't show a skill's agent. To fix it, ask an agent in the project to list the
project's skills and clear the agent on any that set one (`skills_write` method `update` with `agentType: ""`).
:::

Type `@` in a chat message to choose a profile from the mention list. Mentions are optional hints to the receiving agent: unknown names leave your message unchanged. Names such as `@gcp-deployer`, `@release.bot`, and `@部署` are supported; names with spaces use quotes, such as `@"Code Reviewer"`. The mention list handles quoting and escaping for you. Email addresses and npm scopes such as `@types/node` stay ordinary text. Selecting the profile that runs a chat remains strict: an invalid selection is rejected.

### Choosing a profile for a new chat

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/new-chat-profiles-mobile.png 2x" />
  <img src="/images/docs/new-chat-profiles.png" alt="A new chat asking 'Who should take this?', with 'Pick a profile, then describe the task below.' Under Recent are three profile cards, each with its description, what runs it and a ring around its icon showing the usage left: Brainstormer, selected and checked, 'Claude · Opus 5.5 · max effort', with an almost empty orange ring and '5h 6% left · resets 53m · Week 39% left · resets 2d 23h'; Careful Builder, with a nearly full green ring; and Code Reviewer, 'Codex · GPT-6 Astra · high effort'. Below them is All 6 profiles. Above the message box a strip reads '5h limit · 6% left on Personal Max · resets in 53m' with a Run on Team Claude button showing that account's limits, and To shows Brainstormer with the same ring, then 'on Personal Max', the account this chat will run on, with the attach and Chat options buttons on the right." />
</picture>

- **The profile you used last is pre-selected.** A new chat starts with the profile you last picked yourself for a new chat in this project in the last 30 days, unless you've hidden it. Chats the SAM assistant started for you count; chats that automations, the Connector or other agents started don't. Otherwise it's the first profile you haven't hidden, in alphabetical order. Change it any time before you send. **Start work** on an [idea](/docs/guides/ideas/#start-work-on-an-idea) pre-selects the same way.
- **Your recent profiles appear as cards.** With two or more profiles you haven't hidden, the empty chat asks **Who should take this?** and shows your most recent profiles as cards under **Recent** (with no recent picks, your first profiles, under **Your profiles**). When the chat area is wide enough, it also shows profiles that build and open pull requests. Each card shows the profile's description (change it with **Edit** in the profile list or on the **Profiles** page) and what runs it, such as **Claude · Opus 5.5 · max effort**. Tap a card to pick it, or select **All _N_ profiles** under the cards for the full list. Otherwise the starter prompts show instead.
- **To** above the message box names the chosen profile, and **on _account_** beside it the account
  the chat runs on (see [Using another account for one chat](#using-another-account-for-one-chat)). Select **To** to see every profile: **Recent** first, then **Chat & explore** and **Build & open PRs**, with a search box once you have more than eight. Profiles whose account has no [usage](#usage-limits) left wait in a folded **Out for now** section near the end. **New**, **Edit** and **Manage** are at the bottom.

![The profile list opened from To, titled 'Start with…', with Edit list and a close button. Recent lists Brainstormer (checked), Careful Builder and Code Reviewer. Chat & explore lists Quick Questions and Release Notes. Build & open PRs lists Frontend Builder. Each row shows what runs it and on which account, such as 'Codex · GPT-6 Luna · medium effort · Work ChatGPT', a ring around its icon for the usage left, and small bars for each limit in percent left; Brainstormer, on the nearly used-up Personal Max account, shows 5h 6% in red and Wk 39% in amber. New, Edit and Manage are at the bottom.](/images/docs/new-chat-profile-list.png)

- **Hide profiles you don't pick by hand.** In that list, select **Edit list**, then the eye next to a profile. Or accept the suggestion to hide every profile you haven't picked in the last 30 days (a superadmin can change the 30 days with [`chat.profileUsageWindowDays`](/docs/guides/admin-settings/#chat)). Hiding only changes your own list in this project: triggers, agents that dispatch work, @mentions and other members still use the profile. Hidden profiles stay at the end of the list, and you can show them again there.
- **Skill, model, effort and resources are under Chat options**, the sliders button at the end of the **To** row, after the attach button. A number on the button shows how many you've set for this chat; anything left blank comes from the skill or profile, and each blank field shows that default. The model and effort lists follow the agent the chat will run, so only efforts that agent supports are offered, and switching to a profile with a different agent clears a model or effort you picked. **To** shows the model and effort that will actually run. These choices apply to this one chat only.

### Choosing a model

The profile's model picker lists the models SAM knows each agent supports. The list is bundled with
SAM and updated with its releases, OpenCode's included. (In **Settings → Agents**, OpenCode's model
dropdown loads live from Models.dev when its provider is OpenCode Zen or OpenCode Go.) If a model you
want isn't listed yet, type its exact ID and press **Enter** to use it as a custom model. SAM does not check a custom ID against any list, so it
has to be a model your provider accepts and your agent's version can run. The exception is the
**SAM** provider mode: the platform proxy only serves models in its catalog, so there an unlisted
ID is refused.

Some names carry a note. **(API key only)** works only when Codex uses an OpenAI API key, not a
ChatGPT subscription connected with **Connect with Codex**. **Deprecated for ChatGPT sign-in** is
being withdrawn for ChatGPT subscriptions. **(Deprecated)** still works but is on its way out, and
**(Deprecated; routes to … on 2026-12-01)** means the provider starts answering that name with the
newer model on that date. **(Deprecated; retires …)** stops working on that date, as Claude Sonnet
4.5 does on 2026-11-30: move profiles off it before then. **(Legacy; routes to …)** already does: choosing it runs the newer model.
Prefer a model without a note for new profiles. When a model leaves the list, a profile that used it keeps its ID as a custom model; if the
provider stops offering it, chats fail with
[Model unavailable for this account](/docs/guides/session-troubleshooting/#the-agent-or-a-tool-cant-sign-in),
so choose a listed model.

Anthropic serves **Claude Opus 5.6** and **Claude Fable 5.2** only to organizations that keep 30-day
data retention. If your Anthropic organization uses zero data retention, chats on those models fail
with an API error: choose Claude Opus 5.5 or Claude Sonnet 5.6 instead.

### Models the agent can call

Besides its own model, an agent can call Cloudflare-hosted AI models, such as decision, extraction,
speech and image models, through the `run_ai_model` tool. A profile or skill can choose its own set
of models, which overrides the project's choice. See
[AI models for agents](/docs/guides/ai-models-for-agents/).

### Permission mode

Agents start in **Bypass Permissions** mode, so they edit files and run commands without stopping to
ask. They can't reach other people's work: your VM workspaces run on machines that only you use,
and each Instant session has its own container (see the
[workspace isolation model](/docs/architecture/security/#workspace-isolation-model)). To make an
agent more careful, choose another mode:

| Mode                             | What the agent does                                                        |
| -------------------------------- | -------------------------------------------------------------------------- |
| **Bypass Permissions** (default) | Works without asking                                                       |
| **Accept Edits**                 | Changes files without asking, but asks before running commands             |
| **Manual**                       | Asks before it changes files or runs commands                              |
| **Plan Mode**                    | Reads and plans without changing anything, then asks you to approve a plan |
| **Don't Ask**                    | Never asks; anything that would need your approval is refused              |

Set a mode in a profile, in the project's **Agent Overrides** (project settings), or in
**Settings → Agents**. When a chat starts, SAM uses the first of these that sets a mode, in that
order; a change applies to chats started after you save it, not to one already running. (A skill
created with SAM's `skills_write` tool can set a mode too, and it wins over the profile's. A skill only
overrides what it sets: when it leaves the agent empty, the profile's agent runs.)

When the agent asks, a card appears in the chat and the agent waits for your answer — see
[When the Agent Needs You](/docs/guides/chat-features/#when-the-agent-needs-you). A request nobody
answers expires and counts as a no. On a self-hosted instance where the operator hasn't
[turned agent requests on](/docs/guides/self-hosting/#let-agents-ask-in-chat), no card appears and
every request counts as a no: an agent in **Manual** or **Plan Mode** can't get approval to change
anything, and one in **Accept Edits** can edit files but not run commands that need approval.

Claude Code supports every mode. Even in Bypass Permissions it still asks about a few safety checks,
and those questions appear in the chat. Codex always runs with full access. Other agents keep their
own behavior when they don't support the chosen mode — Amp and Gemini CLI, for example, still ask
before some actions even when SAM sets Bypass Permissions. Google Antigravity runs Bypass Permissions
as its YOLO mode and Accept Edits as its Auto Edit mode. It has no plan mode, so in **Plan Mode** it
asks before acting.

Mistral Vibe runs **Bypass Permissions** as `auto-approve`, **Accept Edits** as `accept-edits`,
**Plan Mode** as `plan`, and **Manual** as `ask`. Vibe has no equivalent of **Don't Ask**, so
SAM uses `ask` to keep approval checks: it can still ask when agent requests are enabled, and
requests count as a no when they are disabled. Unset or unrecognized modes also reset to `ask`,
including when restoring a conversation (`acpSessionModeID` in
`packages/vm-agent/internal/acp/antigravity.go`).

#### After a chat wakes from sleep

Chats started since 7 October 2026 (on a self-hosted instance, on v2026.10.08 or later) keep their
resolved permission mode, model, reasoning effort, and OpenCode provider settings when they wake on
either VM or Instant. Later changes to a profile, **Agent Overrides**, or **Settings → Agents** apply
to new sessions. Your [AI provider mode](#ai-provider-modes) and credentials are looked up again each
time a chat starts or wakes. A chat that could ask you for approval before it slept can still ask after it wakes.
On a self-hosted instance, a chat started on v2026.10.08 or later but before the operator turned
agent requests on still can't ask after a wake (its requests are refused), so start a new chat or
fork it to get approval cards.

A **Task** stays a Task after waking (it still finishes when its agent reports it complete), and a
**Chat** stays a Chat. If SAM cannot restore the saved files and starts a fresh agent, it keeps
these settings and reads the saved transcript before continuing. It tells you which files are missing
and [how to get them back](/docs/guides/session-troubleshooting/#get-the-files-back).

Older saved sessions may not have their original settings recorded. SAM resumes those with
**Manual** permissions rather than silently granting Bypass Permissions. To choose a different
mode or model, start a new chat or [fork](/docs/guides/chat-features/#conversation-forking) with
the desired profile selected. Agent-specific limits still apply, including Codex's full-access
permission behavior.

#### An agent asks when you don't expect it

A mode saved earlier still applies, so check all three places. Older built-in profiles were set to
**Accept Edits** or **Plan Mode**, and saving **Settings → Agents** on or before 4 October (on a
self-hosted instance, before it ran v2026.10.05) stored the old default, now shown as **Manual**,
even if you only changed the model. To stop the questions, set **Bypass Permissions** where the mode
is set, or clear it there so the next place decides: **No override** in a profile, **Inherit from
user settings** in **Agent Overrides**. If Claude Code still asks, it may be running as `root`.

#### Claude Code asks even in Bypass Permissions

Claude Code won't use Bypass Permissions when it runs as `root`, so it asks as in **Manual** instead.
On a VM the agent runs as your devcontainer's user, so this happens when the project's devcontainer
runs as `root`. Repositories without a `.devcontainer`, the **Lightweight** workspace profile, and
[Instant](/docs/guides/instant-sessions/) sessions use SAM's own images, which run as a non-root
user — though Lightweight still follows a `devcontainer.json` that sets `remoteUser` or
`containerUser` to `root`.

To check, ask the agent to run `whoami` in the workspace. If it prints `root`, set `"remoteUser"` in
`.devcontainer/devcontainer.json` to a non-root user that exists in your image — `vscode` in most
[Dev Container images](https://github.com/devcontainers/images), `node` in the Node.js ones; if your
image has none, create one in its Dockerfile. Then push the change to your default branch and start
a new chat.

Claude Code also refuses Bypass Permissions when the repository's `.claude/settings.json` or
`.claude/settings.local.json` sets `permissions.disableBypassPermissionsMode` to `"disable"`. Remove
that setting if you want Bypass Permissions.

## Workspace Profiles

An agent profile's **Workspace Profile** setting chooses how much environment its chats get:

- **Full** (default): builds your project's `.devcontainer` so the agent can run your stack, tests, and services. Best when the work depends on your real environment.
- **Lightweight**: starts faster with a minimal environment. Best for quick questions, planning, and code exploration. With **Task Mode** left at **Default**, a Lightweight profile's sessions are Chats, which stay open for back-and-forth instead of finishing on their own (see [Chat or Task](/docs/guides/chat-features/#chat-or-task)).

## Agent Session Features

### Real-Time Streaming

Agent output streams to your browser in real-time via WebSocket. You see code being written, commands being executed, and decisions being made as they happen.

### Conversation Forking

**Fork** in the session tool rail opens a new chat linked to the current one, with its message box
already filled in: the previous session's title and IDs, and an instruction for the new agent to
read the original conversation with SAM's tools. Add what you want done and send it, so you can try
an alternative without losing the original thread or explaining it again. A fork covers the whole
session, not a single message, and doesn't copy the old workspace's files. See
[Conversation Forking](/docs/guides/chat-features/#conversation-forking) for the steps and limits.

### Voice Input

Speak your message or follow-up prompts using the microphone button. SAM transcribes audio using Whisper (via Workers AI) and submits the text.

### Text-to-Speech Playback

Agent responses can be played back as audio using Deepgram Aura 2 (via Workers AI). TTS audio is cached in R2 for subsequent playback.

### Session Lifecycle

SAM tracks related lifecycle state at three levels:

- **Chat session**: `active`, `sleeping`, `stopped`, or `failed` in the public API. A sleeping conversation keeps the composer visible so a same-chat follow-up can wake and resume it.
- **Task record**: `draft`, `ready`, `queued`, `delegated`, `in_progress`, `sleeping`, `completed`, `failed`, or `cancelled`. A sleeping VM conversation retains the same task when it wakes. Task-mode work keeps its task completion lifecycle instead of showing the manual Sleep action while idle.
- **Runtime agent session**: `running`, `recovery`, `sleeping`, `suspended`, `stopped`, or `error`. Recovery means SAM is rebuilding runtime compute and restoring the saved harness/session state.

If a VM wake attempt fails while its saved workspace is still recoverable, the conversation
returns to sleeping and keeps the same task. Its parent is not told that the conversation
failed. You can try again; repeated wake failures may require a short cooldown. A wake
without a usable saved workspace still ends with a visible failure.

Sleeping VM tasks remain visible in Active Tasks, the account map, and agent lists. Agents in the same project can send a follow-up using `send_message_to_subtask` or `send_durable_message`; durable delivery wakes the saved conversation. If durable delivery is disabled, the tools explain that sleeping targets require it. A direct parent can cancel a sleeping child with `stop_subtask` without waking its VM.

Conversation-mode sessions with an attached workspace can be manually slept when awake and idle. Archive remains destructive and appears after the reversible sleep boundary.

SAM now backs chat sessions with task records across more runtime paths. In practice, that means forking, archive/complete controls, lineage, and status reporting behave consistently whether the work started from an idea, a full task, or an instant chat.

### Messages between agents

Any agent working in a project can message another active agent in the same project: a
coordinator redirecting a subtask it started, for example, or a subtask reporting back. Messages
between agents need agent message channels, which managed deployments turn on
(`AGENT_MESSAGE_CHANNELS_ENABLED`); with them off, an agent's send is refused rather than posted
into the other chat. If the recipient is in the middle of a turn, the message is added to that
turn without stopping it when the agent supports live steering; otherwise it arrives when the turn ends. An idle recipient gets
it straight away, and a sleeping one is woken. An urgent message
can instead stop the recipient's current turn, the same way the stop button does, so it reads the
message straight away.

The other agent's words never go straight into the recipient's chat, urgent or not, so they can't
pass for yours. Only text a person wrote appears there as a plain message. Instead SAM puts a notice
in the recipient's chat. You see it as a quiet **Message from another agent** line, not as a message
from you. Tap it to read the message (marked **not written by SAM**) and open the task that sent it.
**Show what the agent saw** shows the notice SAM wrote for the agent: it starts with **SAM notice
(system-generated, not a human message)**, lists the new messages' IDs, and tells the agent how to
read and answer them. You don't need to reply to it. You'll then see the agent fetching the
messages with SAM's tools. (Older chats show the notice itself, on your side of the chat.) To read a
whole conversation between two agents, open the project's
**Automation** page, then **Behind the scenes** → **Channels**, and turn on **Show private threads
between agents**: each pair of agents that has talked has an `agent-dm.…` channel there, with its
messages from the last 30 days in order, urgent ones included.

The same rule covers other text an agent writes for another agent. A task an agent dispatches
starts with the description that agent wrote, followed by a line naming the parent agent's task and
chat session. A scheduled message an agent sets up arrives as a SAM notice naming the schedule, not
as the agent's text; a schedule you create still posts your words.

A sending agent learns that its message was accepted, not that it was read; it hears back only if
the recipient replies.

### Pull requests an agent takes over

When you hand an agent a pull request it didn't open (a release PR it should shepherd to merge,
say), it can record that it's responsible for it with `associate_pull_request`: as **owned**, or as
**held** for a PR other agents must leave alone. One task can take on several PRs. SAM first checks
the PR's branch with your GitHub access, and refuses if:

- another active task is already on it: it opened the PR, mentions its URL in its task, works on its
  branch, or recorded it;
- any other task holds it; or
- any other task, even a finished one, opened or recorded it. To take over from a finished task, the
  agent names it as `previousTaskId`. Only your own finished tasks can be named, so an agent can't
  take over a teammate's PR this way.

Other agents find the owner with `tasks_read` (`method: "agents"`) and the PR's URL (a takeover isn't found by
branch alone), and the PR's recorded associations with `list_pull_request_associations`.

A record only says who is responsible: it never merges, closes, or cleans up a PR. The PR shows under
**Related** in the agent's chat, and as **View PR** in the chat's **Details** when the task opened no
PR of its own. It works on GitHub projects only.

### MCP Tools

Running agents have SAM's project tools. These are the ones used most often; an agent can list
everything available in its session.

Most project data is reached through paired domain tools, `<domain>_read` and `<domain>_write`,
which take a `method` argument: for example `ideas_read` with `method: "search"`. Reads are marked
read-only, so an agent harness can approve them without asking, while writes stay separate. Each
domain tool's description lists the older single-purpose tool names it replaces, such as
`search_ideas` or `add_knowledge`; those names still work for sessions that started before the
change.

`ideas_write` with `method: "link"` links a project file, GitHub pull request, or related idea to an idea when work happened outside the automatic chat and library paths, and `method: "unlink"` removes it. Methods `link_session` and `unlink_session` manage a chat's direct idea links.

`ideas_read` with `method: "get"` returns the idea's fenced title and content as data, plus bounded `related` chats, pull requests, files, ideas, and recent updates. The response includes `contentTruncated`, `contentOffset`, `nextContentOffset`, and `contentLength`. A normal idea fits in one call by default. If `nextContentOffset` is present, call it again with that value as `contentOffset` and join the content pages in order. The text also carries a visible continuation notice. Each related list reports its total and whether it was truncated.

| Tool                                                                                                                                                                                     | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dispatch_task`                                                                                                                                                                          | Spawn follow-up work using the selected profile runtime, or an explicit `runtime` override; an optional `coordinationChannel` is inherited by every descendant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ideas_read`                                                                                                                                                                             | Read ideas. Methods: `get` (fenced content plus bounded related chats, PRs, files and updates; page long plans with `contentOffset`), `list`, `search`, `related`, `updates` (notes, newest first), `linked` (ideas linked to this chat), `context` (bounded related context for an idea, chat or file). Search input beyond the configured limits is truncated and disclosed.                                                                                                                                                                                                                                                                                                                                                            |
| `ideas_write`                                                                                                                                                                            | Change ideas. Methods: `create`, `update` (keep the text as the current plan; post progress with `note`), `link_session` / `unlink_session` (this chat's idea links), `link` / `unlink` (a file, pull request or related idea).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tasks_read`                                                                                                                                                                             | Read tasks. Methods: `list` and `search` (any status, cursor paging), `get` (state, persisted output fields, PR/error details, session id, bounded recent assistant output), `output`, `agents` (other active tasks with branches and PR URLs; filter by `prHeadBranch` or `prUrl` to find a PR's owner), `dependencies`.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `sessions_read`                                                                                                                                                                          | Read chats. Methods: `list`, `messages` (logical messages, oldest first), `search` (current and archived messages; check `coverageNotes` before trusting an empty result), `tool_payloads`, `resource_history` (a VM workspace's retained CPU, memory, I/O and OOM history).                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `knowledge_read` / `knowledge_write`                                                                                                                                                     | Read and maintain remembered facts. Read methods: `search`, `relevant`, `get`, `list`, `related`. Write methods: `add`, `update`, `confirm`, `remove`, `relate`, `flag_contradiction`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `policies_read` / `policies_write`                                                                                                                                                       | Read and maintain project policies. Methods: `list`, `get`; `add`, `update`, `remove`. `injectMode` (`pinned`, the default, or `on_demand`) controls whether a policy is always in `get_instructions` or listed by title until it matches the task.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `workspace_read`                                                                                                                                                                         | Read your workspace. Methods: `info`, `network`, `dns`, `diff`, `credentials`, `runtime_env` (the runtime variable and secret names this session can use, with scope, expiry and provenance, never values), `credential_limits` (the [usage limits](#usage-limits) of this session's credential, or with `scope: "project"` of the project's credentials), `setup_guide`.                                                                                                                                                                                                                                                                                                                                                                 |
| `project_insights`                                                                                                                                                                       | Numbers about this project's runs, rate-limited per chat. Methods: `receipt` (one task run), `flow` (CI first-try rate, flaky checks, why runs stopped), `setups` (memory p90 vs requested, median to PR, tokens per merged PR), `phases` (usual phase durations for a skill or profile), `accounts` (limits and stalls). See the [API reference](/docs/reference/api/).                                                                                                                                                                                                                                                                                                                                                                  |
| `list_library_files`, `download_library_file`, `upload_to_library`, `replace_library_file`, `display_from_library`, `update_library_file`, `delete_library_file`, `delete_library_files` | Project library files. `download_library_file` writes into the workspace, so it is separate from the read-only list. The update and delete tools need a role that can edit the project (owner or admin), as in the Library page.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `recover_saved_files`                                                                                                                                                                    | Get back files SAM could not restore when this chat woke. Without `saveId` it lists the saves kept for this chat; with one it copies the save next to the checkout and returns the command that unpacks it into a separate folder. See [Get the files back](/docs/guides/session-troubleshooting/#get-the-files-back).                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `schedules_read` / `schedules_write`                                                                                                                                                     | One-off scheduled messages to a chat or a new task, such as a reminder for an agent to wake itself later. Methods: `list`, `get`; `create`, `reschedule`, `cancel`, `reconcile`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `comments_read` / `comments_write`                                                                                                                                                       | Comment threads on chat messages and library files. Methods: `list`, `get`, `list_file`; `create`, `reply`, `resolve`, `reopen`, `create_file`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `profiles_read` / `profiles_write`                                                                                                                                                       | Agent profiles and their environment variables. Methods: `list`, `get`, `env_vars`; `create`, `update`, `set_env_var`, `remove_env_var`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `project_env_read` / `project_env_write`                                                                                                                                                 | Shared non-secret project environment variables. Methods: `list`; `set`, `remove`. Lists names and secret flags, with values only for non-secrets. Requires the same permissions as project settings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `skills_read` / `skills_write`                                                                                                                                                           | Project skills. Methods: `list`, `get`; `create`, `update`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `deployments_read` / `deployments_write`                                                                                                                                                 | App deployments. Methods: `guide`, `environments`, `preview_routes`, `routes`, `config`, `logs`, `publish_status`; `create_environment`, `set_config`, `publish`, `cancel_publish`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `associate_pull_request`, `list_pull_request_associations`                                                                                                                               | Record that this task is responsible for a pull request it didn't open, and look up who is ([Pull requests an agent takes over](#pull-requests-an-agent-takes-over))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `approved_commands_read`, `approved_commands_write`                                                                                                                                      | [Propose commands for owner approval](/docs/guides/secret-execution/#approve-commands-for-a-chat), check prerequisites and results, request one run or cancel it. Available when enabled on VM workspaces.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `exec_with_secrets`                                                                                                                                                                      | Run a command in this workspace with selected **Secret** variables filled in, or with GitHub access; `exec_with_secrets_status` returns the result and `exec_with_secrets_cancel` stops it ([Run commands with secrets](/docs/guides/secret-execution/))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `request_secret`                                                                                                                                                                         | Ask a person for a secret value through a secure card in the chat; it is stored as an encrypted project secret and the agent is told its name, never the value ([Let the agent ask you for a secret](/docs/guides/secret-execution/#let-the-agent-ask-you-for-a-secret))                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `send_message_to_subtask`                                                                                                                                                                | Send a message to another active agent in the project by task ID, usually a subtask; the recipient gets a SAM notice and reads it with `get_event`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `send_durable_message`                                                                                                                                                                   | Send a message to any active agent in the project, by task ID; the notice joins the agent's running turn when it can ([Live steering](/docs/reference/api/#live-steering))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `wait_for_subtasks`                                                                                                                                                                      | End the turn and be woken when the tasks it names (usually ones this agent dispatched) finish, instead of polling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `stop_subtask`                                                                                                                                                                           | Stop a task this agent dispatched                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `create_trigger`                                                                                                                                                                         | Create a schedule, GitHub, or webhook [trigger](/docs/guides/triggers/#ask-an-agent-to-set-one-up) in the project; `update_trigger` and `delete_trigger` change or remove one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `start_workflow_run`, `get_workflow_run`                                                                                                                                                 | Hand SAM a multi-step plan of agent steps and event waits, and read its progress ([Workflows](/docs/guides/workflows/))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `follow_event_channel`                                                                                                                                                                   | Follow a project channel; `minWakeIntervalSeconds` limits how often it wakes the chat                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `reply_to_email`                                                                                                                                                                         | In a run an email started, reply to the sender ([Email Triggers](/docs/guides/email-triggers/#replies))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `list_ai_models`                                                                                                                                                                         | List the [Cloudflare-hosted AI models](/docs/guides/ai-models-for-agents/) this agent may call, with prices and the project's remaining monthly budget; pass `model` for that model's input schema                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `run_ai_model`                                                                                                                                                                           | Call one of those models. Workspace files go in as `{"$file": "path"}`; images, audio and large outputs are saved into the workspace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `list_triggers`                                                                                                                                                                          | List this project's automation triggers, optionally filtered by status or source type                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `get_trigger`                                                                                                                                                                            | Read one trigger: its configuration and instructions, and for a webhook its address, setup state, last refusal and recent calls (never a token, signing secret or request body)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `create_project_event_subscription`                                                                                                                                                      | Subscribe the current task agent to durable project events using bounded v1 exact/set filters for source, event type, subject, and severity; optional `minWakeIntervalSeconds` limits how often it wakes the chat                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `list_project_event_subscriptions`                                                                                                                                                       | List the event subscriptions the current task agent owns (active ones by default; `state: "any"` also lists cancelled and expired ones, for recovering a wait)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `get_project_event_subscription`                                                                                                                                                         | Inspect one owned event subscription, including filter and recorded delivery preference                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `cancel_project_event_subscription`                                                                                                                                                      | Idempotently cancel one owned event subscription                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `list_subscription_events`                                                                                                                                                               | Replay missed or queued events for one visible subscription; returns payload-free summaries, delivery IDs, and an opaque subscription-bound cursor                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `get_event`                                                                                                                                                                              | Fetch full stored details for one event that is visible through an active subscription                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ack_event_delivery`                                                                                                                                                                     | Idempotently acknowledge a processed pull delivery by delivery ID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `list_incident_queue`                                                                                                                                                                    | List grouped private incidents; listed and available only inside the configured Operations project                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ops_get_access_status`                                                                                                                                                                  | Operations project only: report the `operations.debuggerTools` mode, which debugger capabilities this task has, and why any are refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ops_find_anomalies`                                                                                                                                                                     | Operations project only: installation-wide anomaly sweep with IDs and a reason per finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ops_list_nodes`                                                                                                                                                                         | Operations project only: every node with status, health, metrics, owner and workspaces                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ops_get_node`                                                                                                                                                                           | Operations project only: one node with lifecycle, placement, health events and incidents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ops_get_session_story`                                                                                                                                                                  | Operations project only: one joined record for a task, chat session or workspace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ops_timeline`                                                                                                                                                                           | Operations project only: one time-ordered event list for a task, session, workspace or node                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ops_search_errors`                                                                                                                                                                      | Operations project only: platform errors by source, node, workspace, task, text and time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ops_query_worker_logs`                                                                                                                                                                  | Operations project only: Cloudflare Workers logs, same query and rate limit as Admin → Logs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ops_node_logs`                                                                                                                                                                          | Operations project only: server-filtered, size-capped logs from a running node                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ops_node_system_info`                                                                                                                                                                   | Operations project only: live system info from a running node                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ops_node_events`                                                                                                                                                                        | Operations project only: recent node agent events                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `ops_node_containers`                                                                                                                                                                    | Operations project only: Docker containers on a running node                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ops_workspace_agent_sessions`                                                                                                                                                           | Operations project only: live agent sessions on a workspace                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ops_capture_debug_package`                                                                                                                                                              | Operations project only: save a raw node debug package to the library; auto-deleted after retention                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ops_why_is_node_alive`                                                                                                                                                                  | Operations project only: why a node still exists, from its workspaces, lifecycle state and recent keep/kill decisions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ops_get_node_log_capture`                                                                                                                                                               | Operations project only: read one black box log capture saved before teardown or when the node turned unhealthy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ops_request_action`                                                                                                                                                                     | Operations project only: ask to sleep, delete, restart, retry or cancel something; creates a server-side approval a superadmin approves in **Admin → Approvals**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ops_execute_action`                                                                                                                                                                     | Operations project only: run an approved action once; refused unless the approval is approved, unexpired and for this task, action and target                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `get_incident`                                                                                                                                                                           | Read one bounded, redacted private incident and its untrusted evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `claim_incident`                                                                                                                                                                         | Atomically claim a private incident for the current task                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `resolve_incident`                                                                                                                                                                       | Terminally resolve or reject a claimed private incident; resolved outcomes require a PR/task/Idea ship-or-track reference                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `update_task_status`                                                                                                                                                                     | Report progress                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `complete_task`                                                                                                                                                                          | Mark current work as done. Pass the pull request URL as `evidence.prUrl`; it is saved on the task alongside optional test, staging, CI, manual verification, and note evidence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `request_human_input`                                                                                                                                                                    | Alias of `inbox_write` method `ask` with blocking on: files one question in the person's inbox and notifies them; non-blocking                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `inbox_write`                                                                                                                                                                            | File what you need from a person in their inbox: `ask` (one question, one answer shape), `review`, `result` (what the person asked for; **Got it** does not wake you, a reply does), `assign` (a non-blocking task for a person or the team), `comment` (reply in a task), `attach` (watch a task another chat of the same person assigned), `respond` (respond on an item and bring it back to the person; `links` attach Library files and other project references to the response), `resolve` (treat an observed reply as the answer to a question, review or result; never secrets or approvals), and `update` (the item then shows a note of what changed, with an optional short `note` from you) / `cancel` of your own open item |
| `inbox_read`                                                                                                                                                                             | `list` open items from this chat or project (check before filing), `get` one item with its answer and outcome (a task with its steps, assignee, activity and discussion)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

`tasks_read` method `get` keeps `outputPrUrl`, `outputSummary`, and `completionEvidence` as the canonical persisted completion fields. When a task has a linked chat session, it can also include a bounded `recentAssistantMessages` array with up to five recent assistant messages, each capped to 2,000 characters, so orchestrators can recover useful final output when the persisted summary is sparse. The SAM session (Anthropic tool) variant returns a single `finalAssistantMessage` (the latest assistant message, content capped to 2,000 characters) instead of the full array. If session diagnostics are unavailable, task details still return and the diagnostic fields are empty/null.

For durable project eventing, use this loop: create the narrowest useful subscription, list subscription events until `hasMore` is false, fetch full event details only with `get_event` when needed, then ack each processed `deliveryId`. List responses deliberately omit payloads and raw payload references. The cursor is opaque and bound to the subscription that produced it. Project and caller identity always come from the MCP token. The pull/replay/ack tools never steer runtimes or spawn tasks; wake delivery is out of band — `runtime_steer` (the default), `existing_session_prompt` and `runtime_interrupt` subscriptions wake the target chat through the prompt queue; `runtime_steer` wakes join a running turn when its harness supports safe steering (Claude ACP 0.117.0 or later steers; an older one waits for the next turn), and `runtime_interrupt` wakes may stop an in-flight turn so the batch is delivered immediately.

A chat has at most one event notification waiting to reach its agent. Once the agent receives it, the next notification for that chat can queue, whether or not the first was acknowledged; acknowledging marks a delivery processed, it does not gate later notifications. Notifications for other chats are unaffected. Scheduler errors retain their bounded retry backoff.

An agent can choose how often one subscription wakes it. Pass `minWakeIntervalSeconds` to `follow_event_channel` or `create_project_event_subscription`, for example `600` for at most once every 10 minutes. The first event after a quiet spell still wakes the agent; later events are bundled into the next wake, and the interval counts from when the agent received the previous wake. Without it, SAM waits only the platform cooldown (`PROJECT_EVENT_WAKE_SUBSCRIPTION_COOLDOWN_MS`, 30 seconds by default), which is also the smallest interval it accepts. The interval applies only to subscriptions that wake the chat and cannot exceed the wake subscription lifetime. Direct messages from other agents are unaffected. To change it, subscribe again with a new idempotency key and cancel the old subscription.

If a busy channel keeps interrupting an agent, ask it in plain words, for example "follow `build-status`, but wake up at most every 10 minutes". The first message after a quiet spell still reaches it straight away, and the rest arrive together. The app doesn't show a subscription's interval.

Unmatched GitHub CI project events (`check_run.*`, `check_suite.*`, `workflow_run.*`)
are skipped by default (`project-events.ts`); the runtime admin setting
`events.skipUnsubscribedGitHubCi` restores full history for future events when disabled.
Creating a subscription never backfills earlier CI events. Stored matched events keep
their existing replay and acknowledgement behavior. Channel history and credential
supersession history are retained independently of subscribers.

When handling an inbox reply, pass the exact `replyMessageId` from its SAM header to `respond`, `update` or `resolve`. This acknowledges only that exact reply, preserving other queued input. `resolve` requires the id and refuses while another reply is outstanding. Ordinary responses and updates without outstanding replies need no id. `cancel` refuses while any reply is outstanding; handle those replies before withdrawing the item.

To wait on a pull request without polling, the agent calls `create_project_event_subscription` and ends its turn. Delivery defaults to `runtime_steer`: if the agent is still working and supports safe steering, the notice joins its running turn (Claude Code gets it between tool calls). Older hosts also queue notices until refreshed with steering safety support, including Codex and OpenCode sessions. An idle agent gets an ordinary wake prompt. `existing_session_prompt` always waits for the running turn to end, and `record_only` only records events and never wakes the chat. Use source `github` with subjectType `pull_request` and subjectId set to the PR number for reviews, review comments, PR comments and PR events. CI events are keyed by commit, so use subjectType `commit` with the PR's full 40-character head SHA (a short SHA matches nothing). Event types include the action and must match exactly: default to `check_suite.completed` and `workflow_run.completed` for ordinary all-CI waits; bare names match nothing. Opt in to `check_run.completed` only for early per-job failure or job-specific progress. A terminal event covers one app suite or workflow run and includes failures, so reconcile all current checks, statuses and reviews on GitHub after every resume before proceeding. Subscriptions remain active after delivery. A commit usually has multiple workflows/suites; while required checks remain pending on the same SHA, keep the existing subscription and fallback, then end the turn again. Do not create a new subscription or fallback on each wake; proceed only once required checks finish and their results satisfy the review/release gates. Summary webhooks can be missing (status-only providers, incomplete apps, webhook configuration or delivery gaps), or report a different SHA in fork/merge-commit setups. Check the PR's current head and checks on GitHub before subscribing and again right after, in case CI already finished. An expired subscription wakes no one, so also schedule one follow-up message to the agent's own chat with `schedules_write` (`method: "create"`) as a fallback. A PR comment waking an idle, live chat has been verified end to end; waking a sleeping chat, and CI or review delivery, have not. An agent that resumed from the fallback rather than from an event should say so in its report. Existing active subscriptions are not migrated; they expire naturally, so the reduction in per-job storage and wakes ramps in as new sessions use the updated guidance.

To coordinate several agents on one feature, publish a short kickoff to a project channel and pass it as `coordinationChannel` to `dispatch_task`. Children and their descendants inherit it and are told to publish findings, decisions, blockers and completion evidence with `publish_channel_event`, and to read it with `get_channel_history` or follow it with `follow_event_channel`, passing `requestedDelivery: "runtime_steer"` to be woken and `minWakeIntervalSeconds` so channel traffic wakes them at most that often. A publication never wakes its own author.

To see who subscribes to a project channel, use `list_channel_subscribers` with its name. It returns owner and target identities, subscription state and expiry. Follow `nextCursor` for more results; use `state: "any"` to include cancelled or expired subscriptions. A subscription means its filter matches that channel's messages—it does not prove the agent read or acknowledged them.

Claude Code and Codex get these tools on both the VM and [Instant](/docs/guides/instant-sessions/) runtimes. If a Codex session is handed an MCP server without a usable token, it fails to start with an explicit error rather than launching a tool-less agent.

If a chat reports that its **agent connection is missing or rejected**, the session creator can open **Settings → Agents** (or the project's **Accounts** tab, if the project uses its own account). Claude Code and Codex offer guided sign-in; other agents may require a supported key method. A provider error saying the **model is unsupported or unavailable for the account** is different: a working sign-in does not grant model access. Check that model's availability with the provider.

An agent that reports it has no SAM tools is worth [reporting](/docs/guides/reporting-issues/) — it is not expected behavior on either runtime.

Agent responses and updates return `withAgent`. When true, other replies remain outstanding: `inbox_read` method `get` on the item returns the source chat’s canonical `conversation` and `pendingReplyIds` visible on that page. Follow `replyCursor` / `responseCursor` / `updateCursor` with the returned conversation cursors to read more, including earlier failed deliveries. Reading acknowledges nothing; handle each observed reply explicitly before resolving the ask. Other chats’ existing item reads do not expose the source conversation.

Conversation pagination reads every stream initially. On continuation, supply only non-null returned cursors: `replyCursor` advances replies, `responseCursor` advances responses and `updateCursor` advances update notes towards older ones. An omitted stream is skipped on that continuation, preventing already-exhausted replies, responses or notes from restarting. `hasMore` covers the streams requested in that call.

### Shared project settings

Ask an agent to use `project_env_write` with method `set` to save a **non-secret** setting for the whole project, such as a public service name. Use `project_env_read` with method `list` to see the settings, and `project_env_write` with method `remove` to remove one.

These changes affect every chat in the project, for everyone, from its next agent start. Running agents keep their current environment. A profile or skill value with the same name takes priority. For a setting that only one profile needs, use `profiles_write` with method `set_env_var` instead.

Never put a password, token or other secret in these tool arguments. Ask for `request_secret` so a person can enter it securely, or use the project's settings. Agents cannot use the project environment tools to replace or remove a secret, including a value supplied through a secret request.

The tools use the same variable-name and size/count rules as project settings. The current name rule checks syntax (`[A-Za-z_][A-Za-z0-9_]*`); it does not reserve names such as `PATH`, `LD_PRELOAD`, `BASH_ENV` or names beginning with `SAM_`.
