---
title: Workspaces
description: How workspaces are provisioned, used, and managed in SAM.
---

A **workspace** is the environment an AI coding agent runs in — your repository, cloned and ready, with the tools the agent needs. You don't create one by hand: SAM provisions a workspace for you automatically when you start working in a project chat. This guide explains that automatic flow and the direct controls available for power users.

## The Normal Flow: Workspaces Come From Chat

You don't start with a workspace — you start with a conversation:

1. From the **Dashboard**, click **New Project** and connect a GitHub repository, or let SAM host a new one where your instance offers it.
2. Open the project. It opens on its [Overview](/docs/guides/project-overview/): describe what you want in the task box at the bottom, or in the project's **Chat**.
3. SAM automatically provisions a workspace, runs your chosen agent, and streams progress back to you. Ask the agent to commit, push and open a pull request when the work is ready.

Provisioning takes a couple of minutes the first time, or seconds when SAM reuses a recently active ("warm") environment. You never have to pick a server or wait at a terminal — the workspace exists to serve the chat.

See [What Happens When You Send Work](/docs/guides/idea-execution/) for what happens after you send work, and how to get a pull request.

## Two kinds of workspace: Instant and VM

A workspace runs either as an **Instant** container on Cloudflare's network or as a **VM** on a cloud provider. Which one you get is an [agent profile](/docs/guides/agents/#agent-profiles) setting:

- **A profile whose runtime is "Instant container"** → Instant. Starts in seconds and needs no cloud account, but has no `.devcontainer` build, no Docker, and no automatic port exposure.
- **Anything else** → a task on a VM, with your full environment.

A task you submit in SAM or with the CLI uses a VM unless its profile's runtime is Instant, so a
project that mainly runs tasks on VM profiles needs cloud compute. Work started through the
[Connector](/docs/guides/sam-connector/) with an **Auto** profile, or none, runs on Instant when
neither you nor the project has a cloud credential connected.

A VM belongs to you alone: SAM never places another person's workspace on it, though several of your
own workspaces can share one. That machine, not the devcontainer, is the security boundary, which
is why your repository's devcontainer settings, including Docker-in-Docker, are applied as written.
See the [workspace isolation model](/docs/architecture/security/#workspace-isolation-model).

Everything below — providers, VM sizes, the terminal, stop/restart/delete — describes the **VM** path. If your sessions are starting in seconds and the agent can't run your build tooling, you're on Instant; see [Instant Sessions](/docs/guides/instant-sessions/) for its behavior, limits, and how to pin a runtime explicitly.

## Where your workspaces run: Bring Your Own Cloud

VM workspaces run on a real cloud VM. If your installation's administrator connected a shared cloud account, compute is provided for you, so you can start working without connecting anything. Otherwise, or when you want VMs billed directly to your own account, SAM follows a **Bring Your Own Cloud (BYOC)** model: you connect a cloud provider once, and every VM runs on your account.

SAM supports seven providers:

| Provider                    | Known for                          | What you connect                                                      |
| --------------------------- | ---------------------------------- | --------------------------------------------------------------------- |
| **Hetzner**                 | European cloud, great value        | An API token with Read & Write access                                 |
| **Scaleway**                | European cloud, GPU options        | An API secret key and project ID                                      |
| **Vultr**                   | Global cloud, hourly billing       | A Personal Access Token with IP access set to **Allow All IPv4/IPv6** |
| **Infomaniak Public Cloud** | Swiss OpenStack cloud              | An application credential ID and secret                               |
| **DigitalOcean**            | Global cloud, simple droplets      | A Full Access Personal Access Token                                   |
| **UpCloud**                 | European cloud with global regions | A dedicated API subaccount username and password                      |
| **Google Cloud**            | Google Cloud Platform              | Workload Identity Federation, or a service-account JSON key           |

### Connecting a provider

1. Open **Settings → Infrastructure** and, under **Cloud accounts**, click **Connect account**.
2. Pick a provider.
3. Fill in that provider's form: use the linked provider console to create the credential, paste it in, and save. Hetzner's form can test the token first; Google Cloud offers **Connect with Google** or a service-account JSON key. SAM encrypts the credential at rest and validates it before the first VM is created.
4. Name the account (for example, Work or Personal). It becomes your default for that provider. A previous default stays connected and shows as **Unattached**.

To change your default cloud account later, connect the new one the same way (or select **Replace your … default** under the provider's accounts). **Make default** and **Use in projects…** are for agent accounts only; to give one project its own cloud account, open the project's **Settings → Accounts** and select **Use a cloud account only this project bills to**.

Once a provider is connected, SAM uses it automatically when it provisions workspaces. You can connect more than one; which provider and region a workspace lands on is decided by the [compute pool](/docs/guides/compute-pools/) and the work's resource requirements. For per-provider VM sizes, regions, and example pricing, see the [Self-Hosting guide](/docs/guides/self-hosting/#user-vm-costs).

:::note
Cloud provider credentials are stored encrypted per user — never as environment variables or shared secrets. In a [shared project](/docs/guides/collaboration/), a member can attach a project-level cloud credential from the project's **Accounts** tab (**Use a cloud account only this project bills to**) so shared work doesn't run on someone's personal account.
:::

For Google Cloud API prerequisites, WIF setup, and permission-error troubleshooting, see [Connect Google Cloud](/docs/guides/google-cloud/).

### Choosing an environment size and profile

When you start a chat you can optionally choose:

- **Agent profile** — which agent, model, and settings to run (see [AI Agents](/docs/guides/agents/)).
- **Workspace profile**, a setting of the agent profile you pick — a **Full** environment that builds your project's `.devcontainer` (best when the agent needs to run your stack), or a **Lightweight** environment that starts faster (best for quick questions and code exploration). Workspace profile and runtime are separate choices: **Full has no effect on an [Instant session](/docs/guides/instant-sessions/)**, which never builds a devcontainer. To get your devcontainer you need a VM workspace.
- **Resources** — how much CPU, memory, and disk this piece of work needs, and whether it wants a machine to itself. Leave it blank to inherit the profile, project, and platform defaults. See [Compute Pools](/docs/guides/compute-pools/#resource-requirements-how-much-machine-work-asks-for).

:::note[Node.js in your devcontainer]
Claude Code, Codex, Gemini CLI, OpenCode, and Amp are installed with npm and need **Node.js 22 or newer** inside the workspace. If the `node` on your devcontainer's `PATH` is older, or there is no npm, SAM installs Node 22 with `n` before it starts the agent. `n` installs into `/usr/local`, where many images (including the official `node` images) keep their own Node, so your project's commands can end up running on Node 22 in that workspace. To avoid that, make Node 22 or later your devcontainer's default `node`, and SAM installs nothing. If your build needs an older Node, install it alongside with a version manager such as nvm, select it explicitly where your build runs, and tell the agent which version your build uses.
:::

## Using a Workspace Directly

Most work happens through chat, but every workspace also has a direct view for hands-on control.
To find one, select **Infrastructure** in the main navigation (between **Tools** and **Settings**;
on a phone, in the menu). It opens the **Nodes** page, which lists each machine with the sessions
running on it (see [What each machine is using](/docs/guides/compute-pools/#what-each-machine-is-using)).
Open **Advanced** on a machine for links to its workspaces, or select **Details** to see all of them
under **Workspaces**. There's no longer a single list of every workspace; old links to the
Workspaces page open Nodes. There's no form for creating a workspace by hand: start a project chat
and SAM provisions one, and old links to the create-workspace form open Nodes.

### Terminal

Open a workspace to get a browser-based terminal — a full interactive shell that behaves like a real terminal.
Shells and agent chats share one row of tabs across the top of the page, so you can run your tests
in one shell, watch a server in another, and keep talking to the agent beside them.

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/workspace-terminal-tabs-mobile.png 2x" />
  <img
    src="/images/docs/workspace-terminal-tabs.png"
    alt="A running workspace called Payments API. The tab row holds a Claude Code chat tab and two terminal tabs, each showing a fix/flaky-checkout-tests branch badge, with a plus button at the end. The selected terminal shows pnpm test checkout finishing with 4 test files and 62 tests passed. On the right, the sidebar's Sessions list names the three tabs: Claude Code, Terminal 1 and tests, with tests marked active."
  />
</picture>

- **Open another shell or chat** with **+** at the end of the tab row: choose **Terminal** for a new
  shell, or an agent's name for a new chat with that agent. A workspace holds up to 10 shells.
- **Rename a tab** by double-clicking it (long-press on a phone), typing a name, and pressing Enter.
  **Drag** a tab to reorder it.
- **Close a shell** with the **×** on its tab. This ends that shell and anything still running in it.
  On a chat tab the **×** stops the agent instead.
- **Find a tab by name.** Each shell's tab shows the branch it is working in, which can leave little
  room for its name. Hover a tab to see its full name, or open the sidebar (**⋮** on a phone): its
  **Sessions** list names every shell and chat, and selecting one switches to it.
- **Reloading the page keeps your shells.** The shells keep running in the workspace, and the
  page reconnects to them with their recent output.
- **Copy/paste and resize** — standard shortcuts work; the terminal fits the window. Press
  **⌘⇧/** (Ctrl+Shift+/ on Windows and Linux) to list the workspace's keyboard shortcuts, including
  a new terminal tab and switching between tabs.

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/workspace-new-tab-menu-mobile.png 2x" />
  <img
    src="/images/docs/workspace-new-tab-menu.png"
    alt="The workspace's tab row with the plus menu open under the plus button. The menu lists Terminal, then Claude Code and Codex, the agents connected to this account."
  />
</picture>

Multiple terminal tabs are on by default. Before 21 December 2026 (release v2026.12.21.2),
installations deployed by the [installer](/docs/guides/installer/) showed a single shell with no
tabs. A web app built with `VITE_FEATURE_MULTI_TERMINAL=false` still shows one shell; see
[Web UI (Build-Time)](/docs/reference/configuration/#web-ui-build-time).

### What SAM sets in the workspace

SAM sets these environment variables for the agent in a workspace, so the scripts it runs and your
agent instructions can tell they are on SAM and which project, chat and task they belong to. On a
machine shared by several chats, each chat's agent gets its own values. A value SAM has nothing for
can be missing (for example `SAM_TASK_MODE` in a chat started directly in a workspace), so scripts
should handle an unset variable.

| Variable              | What it holds                                                             |
| --------------------- | ------------------------------------------------------------------------- |
| `SAM_WORKSPACE_ID`    | The workspace's ID. Its presence is the way to detect SAM                 |
| `SAM_WORKSPACE_URL`   | The workspace's own address                                               |
| `SAM_API_URL`         | The SAM API's address                                                     |
| `SAM_NODE_ID`         | The machine it runs on                                                    |
| `SAM_PROJECT_ID`      | The project                                                               |
| `SAM_CHAT_SESSION_ID` | The chat                                                                  |
| `SAM_TASK_ID`         | The task behind the chat                                                  |
| `SAM_TASK_MODE`       | `task` or `conversation`: whether the session is a **Task** or a **Chat** |
| `SAM_REPOSITORY`      | The repository, as `owner/repo`                                           |
| `SAM_BRANCH`          | The branch the workspace checked out                                      |

### Agent chat in a workspace

Click **+ New Chat** to start an AI coding session directly in the workspace. If you've connected more than one agent, you can choose which one to use. Each chat runs in its own tab alongside your shells.

A workspace that a project chat started also lists that chat under **Sessions** in its sidebar,
and you can talk to its agent from this page too.

- **To stop the agent**, select the stop button on the chat's row. Closing the chat's tab also
  stops its agent. A chat whose agent isn't running shows its state, such as **sleeping** or
  **stopped**, instead of a stop button.
- **To carry on**, type your next message as usual. SAM first restarts the same agent, with the
  conversation and the workspace's files as they were, then sends your message. If the agent can't
  be restarted, nothing is sent: your message stays in the box with the reason, so you can try
  again or continue in the project chat.

## Managing Workspaces

On a machine's page, each workspace has **Open** (or **Start**, when it's stopped) and a menu with
**Stop** (while it's running), **Restart** (once it's stopped) and **Delete**.

### Stopping

**Stop** a workspace to power down its environment while keeping the record so you can restart later. A stopped workspace no longer uses its machine, but the machine keeps billing while other workspaces run on it, and for its warm period after the last one stops (see [Warm reuse](/docs/guides/compute-pools/#warm-reuse)).

### Restarting

**Restart** provisions a fresh environment and re-clones your repository.

:::caution
Restarting starts from a clean checkout. Any uncommitted changes from the previous session are lost — always push your work before stopping.
:::

### Deleting

**Delete** permanently removes a workspace and cleans up everything associated with it.

### Removing a machine

A machine's menu (**⋮**) on the Nodes page has **Stop** and **Delete**, and its page has **Stop Node** and **Delete Node** (**Delete Node Only** on a machine that
hosts [app deployments](/docs/guides/app-deployments/)). Deleting a machine deletes its server at
your cloud provider. SAM can take a while to finish, and it waits on purpose while something on the
machine still needs keeping; a red line on the machine says why. If a machine stays for a long time,
see [A node won't go away](/docs/guides/session-troubleshooting/#a-node-wont-go-away).

## Machine sizing

You do not pick a server. You state what the work needs — **vCPU**, **memory**, **disk**, and
optionally an **exclusive node** — and SAM picks a machine that satisfies it from the instance
types your [compute pool](/docs/guides/compute-pools/) permits.

Requirements are inherited field by field, so you only set what you care about:

```
task  →  trigger  →  skill  →  agent profile  →  project  →  platform default
```

The platform default is 2 vCPU, 4 GB RAM, and 15 GB disk. If the project's devcontainer image or
build is large, set **Disk (GB)** in the project baseline, so work doesn't run out of space. Set a project baseline in
**Project → Settings → Infrastructure → Default Resources**, a per-profile or per-skill default in
their editors, or a one-off override under the sliders button (**Chat options**) above the chat composer.

SAM provisions the exact provider instance type the pool selected, and records what the machine
actually reports about itself. A node's detail page shows both: **Observed hardware** (from the
cloud provider) next to the **Configured offering** the pool asked for. When a provider omits CPU,
memory, or disk details, they are recorded as unknown rather than inferred
(`packages/providers/src/native-vm-config.ts`), and a machine SAM cannot measure is never given
work.

Offering selection accounts for the memory held back for the host itself. With the default 1 GiB
reserve, a 4 GiB offering can host at most a 3072 MiB workspace reservation, so a request for more
than 3 GiB needs a larger offering, and at most two legacy `small` slices (1152 MiB each) share one.
Admission uses the same reserve, so a machine started for a request can always take it unless the
host is measured using more than the reserve. If no allowed offering fits, submission fails with a
resource-capacity error **before** anything is provisioned, rather than starting a machine that
cannot hold the work.

:::note
Older projects, profiles, and tasks may still carry a legacy `small` / `medium` / `large` label.
It still works — SAM translates it into compatibility workload requirements — but it is shown as
_Legacy_ in the resource editor with a link to clear it. Prefer explicit vCPU, memory, and disk
values. Legacy labels are packing slices, not provider hardware: the current adapter targets three
`small` workloads on the default 2 vCPU / 4 GiB / 40 GiB class shape, and two `medium` or `large`
workloads on the matching 4 / 8 / 80 or 8 / 16 / 160 class shapes. Pools still admit strictly by
resource requirements.
:::

:::note
Creating a workspace directly (rather than through chat) is an advanced path intended for hands-on infrastructure control. It requires a project to already be imported and a connected [cloud provider](#where-your-workspaces-run-bring-your-own-cloud), unless your installation's administrator provides compute for you.
:::
