---
title: Quickstart
description: Start chatting with an AI coding agent on your repo in minutes.
---

This guide covers two paths: **using an instance someone already runs** (your team's, or one you
installed) or **self-hosting** your own. There is no public SAM you can sign up for: SAM runs in
your own Cloudflare account, on your own cloud.

## Using an Existing Instance

SAM is chat-first: you pick a repository, describe what you want in a chat, and SAM runs an AI
coding agent that reads your code, makes changes, and can open a pull request when you ask it to
publish. It provisions the environment for you — you don't manage servers.

### 1. Sign In

Open the instance's web UI (`app.` on its domain) and sign in with GitHub, Google or GitLab,
whichever it offers. Where the instance can send email you can also select **Email me a sign-in
code**: enter your email, then the 6-digit **Sign-in code** from the email. A code expires after 5
minutes; **Send a new code** gets another. Email codes only sign in an account that already exists
(and, on a new installation, its administrator), so the first time, use one of the other buttons
unless you are the person who installed SAM. If an emailed code is the only option and you don't
have an account yet, ask the person who runs SAM to add GitHub, Google or GitLab sign-in.

If SAM says your account is waiting for approval, the instance approves new accounts by hand: ask
the person who runs it to approve you.

<img
  src="/images/docs/sign-in-email-code-mobile.png"
  alt="The SAM sign-in page after asking for a code. It reads &quot;If dana@example.com can sign in here, a code is on its way.&quot;, then a Sign-in code field showing the 123456 placeholder, a Sign in button, and the links Use a different email and Send a new code."
  width="320"
/>

### 2. Let SAM Set You Up

The first time you sign in, SAM walks you through the rest. It only asks what your instance and
account leave open, so you may see fewer screens than this:

1. **Hi, I'm SAM.** Select **Let's get you set up**. (**I'll look around first** skips it; select
   **Complete Setup** in the sidebar to come back.)
2. **Where should your agents work?** **Right here, on Cloudflare** starts
   [Instant](/docs/guides/instant-sessions/) chats in seconds with nothing to connect, but without
   Docker or your devcontainer. **On this installation's machines** uses machines the instance's
   administrator already set up. **On my own cloud account** connects your Hetzner, DigitalOcean,
   Google Cloud or other account for full machines.
3. **Where should your code live?** **Let SAM keep it** creates a new Git repository for you with
   no GitHub needed, where the instance offers it. **On GitHub** (or **In my GitHub repositories**,
   if you've already connected GitHub) works on your GitHub repositories.
4. **The steps.** A row at the top shows the steps left: **Agent**, **Cloud**, **GitHub**,
   **Project**.
   - **Who should do the coding?** Pick an agent, then how it signs in: **Sign in** with your
     Claude or ChatGPT subscription (**Connect with Claude Code** or **Connect with Codex** opens
     the guided sign-in), **API key**, or **SAM AI** when the instance offers SAM-managed AI.

     <img
       src="/images/docs/onboarding-agent-mobile.png"
       alt="The Agent step, titled Who should do the coding?, with the steps Agent and Project shown above it. Claude Code is selected from seven agents (Claude Code, OpenAI Codex, Gemini CLI, Google Antigravity, Mistral Vibe, OpenCode and Amp). Below, Sign in is chosen over API key, with a Connect with Claude Code button and the note that it signs in to your Claude subscription with no setup token to paste."
       width="320"
     />

   - **Which cloud should I use?** Connect your cloud account (only if you chose your own).
   - **Let me into GitHub.** **Install the GitHub app** on the repositories you want, in the new
     tab. SAM notices when you're done. If you signed in with an email code or Google, this step
     shows **Connect GitHub** instead, which takes you to **Settings → GitHub**: connect GitHub there
     (see [Add a Repository](#4-add-a-repository)) and install the GitHub App on the same page.
     Setup closes when you leave it; select **Complete Setup** in the sidebar to finish the rest.
   - **What are we building?** Name a new project, or choose a **Repository**, then **Create
     project**. SAM also creates the project's first [agent profile](/docs/guides/agents/#agent-profiles)
     for the agent you picked: an Instant chat profile, or a full-machine profile that works on its
     own and pushes its branch. The full-machine profile's description says it opens pull
     requests, but like every agent it opens one only when you ask (see [Chat](#5-chat)).
5. **We're ready.** Select **Start your first chat**, and skip ahead to [Chat](#5-chat).

<img
  src="/images/docs/onboarding-where-agents-work-mobile.png"
  alt="A setup card asking &quot;Where should your agents work?&quot; with three choices: Right here, on Cloudflare (starts in seconds, great for chatting and changes), On this installation's machines (full machines your admin already set up) and On my own cloud account (Hetzner, DigitalOcean, GCP and more)."
  width="320"
/>

The steps below do the same by hand, for example to add a second agent or another repository
later.

### 3. Connect an AI Agent

Go to **Settings → Agents** and click **Connect account**. Pick the AI coding agent you want to use — Claude Code, OpenAI Codex, Gemini CLI, Google Antigravity, Mistral Vibe, OpenCode, or Amp — connect it, then give the account a name such as Work or Personal. Depending on the agent, you'll paste an API key or connect a subscription. For Claude Code and Codex, a [guided sign-in](/docs/guides/agents/#connecting-a-subscription-with-guided-sign-in) links your Claude Max/Pro or ChatGPT plan in the browser — no terminal needed. Your credentials stay encrypted in the database — they're never stored as environment variables.

:::note
You need cloud compute to submit tasks. On an instance someone else runs, the administrator may provide machines. You can also [use a Linux computer or a Mac you already have](/docs/guides/own-machines/). To work without any cloud credential at all, use an agent profile whose runtime is **Instant container** — [Instant sessions](/docs/guides/instant-sessions/) start in seconds but don't build your `.devcontainer` or provide Docker, and publication still requires an explicit request to the agent. If you're self-hosting or the operator requires it, add a [Hetzner API token](https://console.hetzner.cloud/), [Scaleway secret key](https://console.scaleway.com/iam/api-keys), [Vultr API key](https://my.vultr.com/settings/#settingsapi), [Infomaniak application credential](https://docs.infomaniak.cloud/identity/applications_credentials/), [DigitalOcean token](https://cloud.digitalocean.com/account/api/tokens), [UpCloud API subaccount](https://hub.upcloud.com/people/accounts), or GCP credential under **Settings → Infrastructure → Cloud accounts**. See [Bring Your Own Cloud](/docs/guides/creating-workspaces/#where-your-workspaces-run-bring-your-own-cloud) for the full list.
:::

### 4. Add a Repository

To work on GitHub repositories, go to **Settings → GitHub** and click **Install GitHub App** on the repositories you want to use with SAM. This grants SAM access to those repositories. Skip this if SAM will host your new repository.

**Signed in with an email code or Google?** SAM starts work on a repository with your own GitHub
authorization, so connect GitHub to your SAM account before you install the app:

1. In **Settings → GitHub**, under **Connected accounts**, select **Connect GitHub** (or
   **Connect GitLab**, where your installation offers it).
2. SAM emails you a one-time confirmation. Open its link **in the same browser**; it expires after
   five minutes.
3. Select **Confirm connection to GitHub**, then approve on GitHub. You come back to SAM with GitHub
   listed as connected, and can install the GitHub App.

![Connected accounts in Settings → GitHub after opening the confirmation link: "Confirm the connection below to finish the email sign-in check.", with GitHub not connected and a Confirm connection to GitHub button, and GitLab with a Connect GitLab button.](/images/docs/connected-accounts-confirm.png)

GitHub now also works as a sign-in method for that same account. **Disconnect GitHub** in the same
list removes it again. If you were added to a GitHub project without connecting GitHub, starting a chat
there shows **Connect GitHub to continue** with a button that opens this page.

Then, from the **Dashboard**, click **New Project** and pick a repository that has the GitHub App installed, or, where your instance offers it, let SAM create and host a new repository for you with no GitHub needed. A project links that repo to its chats, agents, and activity. During setup, your conversation agent becomes the project's default agent. If you also configure a task agent, that agent becomes the default instead. Tasks and automations without a selected profile use this default; change it later in **Project Settings → Agents → Default Agent Type**.

### 5. Chat

Open your project. It opens on its [Overview](/docs/guides/project-overview/): type what you want done in the task box at the bottom, or go to **Chat** in the project navigation (the **Chat** button in the app bar on a phone) and type it there — for example, "add input validation to the signup form, write tests, and open a pull request." Pick who does it first: with two or more profiles, the empty chat asks **Who should take this?** and shows your recent profiles as cards, and **To** above the message box shows the one you've chosen (see [Choosing a profile for a new chat](/docs/guides/agents/#choosing-a-profile-for-a-new-chat)). SAM provisions a workspace, starts that agent, and streams its progress to you as it works.

**Say when you want a pull request.** SAM itself doesn't commit, push, or open pull requests, and the agent opens one only when asked: put it in your message, or ask once the work looks right. To make it the default for a profile, edit the profile on the project's **Profiles** page, expand **Execution**, and add the instruction to **System Prompt (append)**.

If you set up by hand and SAM asks you to create a profile, choose **Build and open PRs**, then **Cloud VM**, for work like this. Despite its name, that choice doesn't tell the agent to open pull requests: it sets the profile up to work as a Task on a VM, so you still ask for the pull request. **Chat and explore** and **Instant container** profiles are for questions and back-and-forth: their chats stay open for your next message instead of finishing on their own.

### 6. Come Back Later

You don't have to watch the chat while the agent works. The **Dashboard** keeps an **Active Tasks** list across all your projects: your six most recently active tasks — ranked by their latest message, or by when they started if they have none yet — refreshed automatically.

Each card shows the task's status, the project it belongs to, when you submitted it, and when its last message arrived. A dot shows where the task stands: **Active** or **Working** means it is starting up or its machine is running (Active if there was a message in the last 15 minutes), **Sleeping** means it is asleep and can be woken, and **Idle** means nothing is running for it right now. **Waiting** or **Needs you** means the agent hit a usage limit; see [Waiting for a provider limit reset](/docs/guides/session-troubleshooting/#waiting-for-a-provider-limit-reset). A running task isn't necessarily busy — a line below the project name shows its current step, such as **Waiting for follow-up...** when it's your turn. Select a card to open its chat.

A sleeping conversation still counts as active — you can wake it for up to a week by default — which is why the list is ranked by recent messages rather than by start time: whatever you touched most recently stays on top, and dormant work drops off. The list only includes your own tasks that are queued, in progress, or asleep: finished, cancelled, and failed tasks are left out (even a failed task whose chat you can still wake), and so are teammates' tasks in a shared project. Find those in the project's session list. Anything an agent needs from you (a question, a permission, a secret, a review) lands in your [Inbox](/docs/guides/inbox/), with a notification; so do the **Problems** SAM files when a task fails to start or a chat can't wake. Open **Inbox** in the navigation to answer from one list instead of visiting each chat. A project's [Overview](/docs/guides/project-overview/) shows its share under **Needs you**. To choose which notifications you get, see [Notifications](/docs/guides/notifications/).

That's the whole loop: **pick a repository → chat → ask for a pull request → review it.** No server setup required.

## Self-Hosting

To run your own SAM you need a Cloudflare account on the **Workers Paid plan** ($5/month, for
Durable Objects and Containers) and a domain whose DNS Cloudflare manages.

Install with **the installer**. One command puts the installer in your own Cloudflare account,
which takes a terminal and a small Cloudflare API token. Then, in your browser, you sign in with
Cloudflare, pick a domain, approve, and about half an hour later your SAM is live, with no GitHub
fork and no secrets to copy. See [Install SAM with the installer](/docs/guides/installer/).

**Already run SAM from a GitHub fork?** Installing and updating through a fork's GitHub Actions is
being retired, because it runs your installation's deploy in public CI logs. An installer from 27
November 2026 or later, in your own Cloudflare account, can
[take over](/docs/guides/installer/#move-an-existing-sam-to-the-installer) the SAM your fork deployed, so
updates come from the installation service in your own account instead. Until you move, the fork
keeps working as described in the [Self-Hosting Guide](/docs/guides/self-hosting/).

## Next Steps

- [AI Agents](/docs/guides/agents/) — choose and configure your coding agent
- [What Happens When You Send Work](/docs/guides/idea-execution/) — what happens after you send work, and where it lands
- [Ideas](/docs/guides/ideas/) — keep a list of work for later, and start an agent on it
- [Core Concepts](/docs/concepts/) — the vocabulary behind projects, agents, and workspaces
- [Use SAM from Claude and ChatGPT](/docs/guides/sam-connector/) — check on your work and start chats from the AI app you already use
