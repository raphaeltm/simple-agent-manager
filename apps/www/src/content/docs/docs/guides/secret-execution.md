---
title: Run commands with secrets
description: Why a variable you marked Secret shows up as a placeholder in your agent's workspace, how the agent runs commands that need it with exec_with_secrets, and how an agent can ask you for a secret without it entering the chat.
---

A variable you mark **Secret** is kept out of the agent's environment, so the agent can't print,
paste, or commit it by accident. When a command needs the value (a deploy, a database migration, a
call to a paid API), the agent runs that command with `exec_with_secrets`, which fills in only the
secrets it names, for that one command.

## What you'll see

In a workspace started on or after 14 October 2026 (on a self-hosted instance, v2026.10.14 or later),
a Secret variable holds a placeholder instead of its value, for example:

```text
__SAM_SECRET_REQUIRES_EXEC_WITH_SECRETS__STRIPE_KEY__
```

That's what the agent sees in its shell. A
command that reads the variable directly gets the placeholder and fails to authenticate.

Nothing else changed: variables without **Secret** ticked keep their real values, and runtime files
(including secret file content), agent sign-ins, Git access, and the
[MCP servers you add in SAM](/docs/guides/mcp-servers/) work as before. Chats that were already running when your instance updated keep their real values;
a new chat, or one that wakes from sleep, gets placeholders.

## Approve commands for a chat

Suppose you want the agent to test an export, build it, then check a sample with a read-only key.
The project owner can approve those commands once for that agent and chat. An administrator
first needs to turn on `approvedCommands.enabled` under **Admin → Settings → Operations**.
Use a VM workspace with a Git checkout. If SAM reports an outdated VM agent, sleep the
chat and wake it on an updated VM. Instant workspaces don't support these commands.

1. Ask the agent to propose the commands. Say which steps must pass before the sample check.
2. Open the request in your Inbox, or open **Commands** in the chat. Review every command, its arguments, setup steps,
   time limit, dependencies and the names of any keys. Decline if you want changes.
3. If a command needs a key, enter it in the approval form. Approve the set. Keep the key out
   of chat. SAM encrypts it for that revision. It won't appear as a project secret
   that the agent can select for other commands.
4. Ask the agent to run a step. Each step needs its own request. After a test passes,
   the agent can inspect the result before asking for the build. Approval covers repeat runs.
5. Open **Commands** in the chat to see recent results, cancel a run or revoke approval.
   A replacement takes effect only when approved. Approving a replacement starts with
   no passing results and requires you to supply the keys again.

![The Commands panel of a chat with a proposal waiting for you: a red warning that a command with a key runs in the agent's container and what that means, then the commands test-export, build (which needs test-export to pass first) and check-sample.](/images/docs/approved-commands.png)

**What counts as a pass?** The command must exit successfully and leave the same clean Git
commit. Staged edits, unstaged changes and untracked files count as changes. If you rerun
a test, a build that depended on the earlier test needs to run again. Sleep alone leaves
completed passes intact. Waking on the same clean commit can reuse them, even though
ignored files such as local build outputs might be missing.

A pass counts once SAM has recorded it. If the workspace stops before SAM can confirm
the result, the command may already have taken effect. Check what happened before
retrying. SAM never automatically repeats a command. The chat shows recent runs and
indicates when older ones are omitted. For an older run, ask the agent to check its
status using the run ID.

**What does the agent see?** The end of the command's output, including when it fails, times out
or is cancelled. Setup output isn't kept. SAM stores the last 8,192 characters by default
(`approvedCommands.output`) of stdout followed by stderr, so a long stderr can push stdout out. SAM
redacts it with the same code as [`exec_with_secrets`](#ask-the-agent-to-run-the-command) output:
the key becomes `[REDACTED]`, and other text that looks like a generated credential is masked. Because
SAM keeps this output, it also masks what follows a word such as `password:` or `token=`.

**Who else can see the output?** Project members, under **Commands** in the chat, and the agent's AI
provider, because the agent reads it. SAM keeps the output with the run. Revoking the approval
doesn't delete it.

**What is the risk of giving a command a key?** The command runs in the agent's own container,
and anyone who gets the key can do whatever it allows.

- SAM supplies the value only to the approved command, as `SAM_COMMAND_SECRET`. The optional
  setup step runs without it. Other processes in the container could still read it during the run.
- You approve the command line, not the files behind it. A script it runs can change between
  commits. Files Git ignores, such as `node_modules`, can change at any time.
- The command could write the key to a file or send it over the network.
- Redaction covers the key as you entered it, without spaces or line breaks around it, and each
  line of 20 or more characters of a multi-line key. It misses a partial, encoded or altered copy, and can't hide a
  very short key well.
- Data the command fetches with the key isn't redacted. If a sample check prints customer records,
  SAM keeps them in the output.

A project secret used with `exec_with_secrets` carries the same risks, and the agent chooses that
command itself. An approved command runs only the command line you approved, on a clean commit, after its
prerequisites pass. Revoking stops future use and requests cancellation of active work. It cannot
undo actions already taken.

An approved command gets no GitHub token from SAM. One that calls `gh` has to reserve a GitHub token
as its key and set `GH_TOKEN` from `SAM_COMMAND_SECRET` itself.

## Mark a variable as Secret

- **For a project:** **Settings → Runtime**, under **Environment Variables**. Enter the key and value,
  tick **Secret**, and add it. Project owners and admins can do this.
- **For a profile:** open the project's **Profiles**, edit the profile, and use **Runtime
  Environment**.
- **For a skill:** open **Skills**, edit the skill (after you've created it), and use **Runtime
  Environment**.

If the same name is set in more than one place, the skill's value wins over the profile's, and the
profile's over the project's. A name only counts as Secret if the value that wins is marked Secret.

## Let the agent ask you for a secret

When an agent needs a key you haven't stored yet, it can ask for it with the `request_secret` tool
instead of asking you to paste it into the chat. A **Secret requested** card appears in the
conversation with the variable name, the agent's reason, and how long the value will be kept. You
also get a **Secret requested** notification (as do the project's owners and admins when your role
can't supply secrets). Notifications are best-effort: if one doesn't arrive, the card is still
waiting in the chat until the request expires.

1. Type or paste the value into the card and select **Save secret**. If the name already exists in
   the project, tick **Replace the existing value** first. The tick applies to the value you were
   shown: if someone changes it before you save, the card asks you to confirm again.
2. SAM stores it encrypted as a project **Secret** variable and tells the agent, by name only, that
   it's ready. The agent can use it with `exec_with_secrets` straight away, without restarting.
3. Or select **Decline**, and the agent is told not to wait for it.

The value goes from the card to SAM directly. It is never sent to the agent, written into the chat,
or included in the agent's tool results or notices.

What to know:

- **Who can answer.** Project owners and admins (the people who can edit project secrets). A
  maintainer sees the card and its status but not the input.
- **Who can use it.** It is a project secret, so every project member's agent sessions can use it,
  like one you add in **Settings → Runtime**.
- **Expiry.** The agent can ask for the value to expire, for example after an hour. After that,
  `exec_with_secrets` refuses it and agents no longer see it; it shows as **expired** in
  **Settings → Runtime** until a daily cleanup deletes it. Expiry can't take back a value a command
  already received while it was valid.
- **Open requests expire too.** A request nobody answers closes after a day by default, and the agent
  is told. Asking again for the same name in the same chat shows the open card rather than a new one.
- **Where it came from.** In **Settings → Runtime**, values supplied this way carry a **collected**
  badge with who supplied them, when, the agent's reason, and a link to the chat. Delete or replace
  them there like any other variable; replacing one by hand makes it an ordinary, non-expiring value.
- **If saving says the agent wasn't confirmed to be told**, SAM keeps retrying for an hour; you can
  also tell the agent in the chat that the name is ready.
- **Names a profile or skill already sets** can't be requested: the profile or skill value would win,
  so the agent is told to use that one or pick another name.

An administrator can change how long requests stay open, the shortest and longest expiry an agent can
ask for, how many open requests one chat may have, and how long finished requests are kept, in
**Admin → Settings** under **Chat** (see [Admin settings](/docs/guides/admin-settings/#chat)).

## Ask the agent to run the command

Tell the agent which command needs which secret, for example:

> Run `npm run deploy` with `exec_with_secrets`, using the secret `STRIPE_KEY`.

The command runs in the same workspace, as the same user, with the same files and network; only the
named secrets are filled in. Any agent with SAM's tools can do this, on a VM or on
[Instant](/docs/guides/instant-sessions/). The result comes back when the command finishes, and
wherever a secret's exact value appears in the output, it's replaced with `[REDACTED]`. So is
each line of 20 or more characters of a multi-line secret. Other text
that looks like a generated key, such as a long `Bearer` token, is masked too. The chat shows the
command and the secret names, never the values.

By default a command can run for up to an hour (10 minutes unless the agent asks for longer). Up to 8
can run at once on one machine, and up to 6 of those in one workspace. An operator can change these
with `SECRET_EXEC_TIMEOUT_MS`, `SECRET_EXEC_MAX_TIMEOUT_MS`, `SECRET_EXEC_MAX_ACTIVE` and
`SECRET_EXEC_MAX_ACTIVE_PER_WORKSPACE` (see
[VM agent configuration](/docs/reference/vm-agent/#configuration)). While one runs, the session counts as busy, so it won't go to sleep.

## Give a command GitHub access

On a GitHub project, an agent runs `gh` and calls the GitHub API the same way. It asks for `read` or
`write` access, and SAM gives that one command a current GitHub token:

> Comment on pull request 12 that the build is fixed.

There's nothing to store or set up. Before each command, SAM checks on GitHub that the person the
chat runs for can still reach the repository. The token then covers the project's repository and
any other repositories selected in the project's settings:

- **`read`** can look at everything the SAM GitHub App can see there, and change nothing.
- **`write`** can also make the changes the App is allowed to make.

A profile's **Platform Policy → GitHub CLI access** limits both, for everyone who runs that profile.
A chat opened without a profile gets the limits of the workspace it runs in.
The token lasts at most an hour, so a longer command can lose GitHub access before it finishes.
Plain `git fetch` and `git push` don't need this; they work in the workspace's shell.

## What it doesn't cover

`exec_with_secrets` protects against accidents, not against the agent itself: the command can read
the values it's given, and a value written to a file, encoded, or transformed isn't redacted.

A program that reads the variable when it starts, outside `exec_with_secrets`, sees the
placeholder. That includes a dev server the agent starts outside that tool, an MCP server from the
repository's own config, and hooks. Either start it through `exec_with_secrets` (its one-hour limit
applies), save the variable again under the same name with **Secret** unticked (SAM never shows a
secret's value, so enter it again; chats started after that can read it), or deliver the value as a
runtime file instead.

## Troubleshooting

- **"Secret execution unavailable: verify the active session, selected names and VM
  compatibility".** The name isn't a Secret variable for this project, profile, or skill, the
  workspace isn't running or can't be reached, or the chat started before your instance updated
  (start a new chat).
- **"Secret execution did not answer in time".** The machine was too slow to answer, and the command
  may have started. The message contains the job ID: have the agent check that job before it runs the
  command again.
- **"Secret execution refused (…)".** The workspace turned the command down. The reason is in the
  brackets:
  - `workspace_busy` or `node_busy`: as many commands as allowed are already running in this
    workspace, or on its machine. Have the agent wait for one to finish.
  - `session_inactive`: the agent isn't running. Send a message to wake the chat.
  - `container_changed`: the workspace's container was replaced. Start a new chat.
  - `container_unavailable`: the machine couldn't find the workspace's container. Have the agent try
    again; if it keeps failing, start a new chat.
  - `key_conflict`, `invalid_request`, `secret_unavailable` or `job_not_found`: the agent's request
    was wrong; the message tells it what to change.
  - `storage_unavailable`: the machine couldn't save or read the result. Have the agent check the
    job's status before it repeats a change.
- **"No GitHub token (…)".** The command asked for GitHub access and SAM didn't start it. If the agent
  was repeating a change whose first answer got lost, the first one may still have run, so have it
  check. The reason is in the brackets:
  - `owner_sign_in_required`: the person the chat runs for signs out of SAM and in again with GitHub.
  - `repository_access_revoked`: that person can't reach the repository on GitHub any more, or it was
    removed from the repositories the SAM GitHub App can use. Restore whichever is missing.
  - `app_not_installed`: the SAM GitHub App is no longer installed for the repository.
  - `profile_policy_no_write`: the chat's profile allows no GitHub changes. Change **Platform Policy →
    GitHub CLI access** on the profile.
  - `profile_policy_invalid`: open that setting on the profile and save it again.
  - `github_refused`: the profile asks for a permission the GitHub App doesn't have. On a self-hosted
    instance, see [Let agents open pull requests](/docs/guides/self-hosting/#let-agents-open-pull-requests).
  - `not_github_repository`: the project's repository is on GitLab or SAM Git.
  - `github_unavailable` or `internal_error`: ask the agent to try again in a few minutes.
- **The agent won't start, with "managed secret … conflicts with harness environment
  authentication".** A Secret variable has the same name as the variable the agent's own connected
  credential is passed in, such as `ANTHROPIC_API_KEY`. Rename the variable or delete it.
- **"Managed environment contains an unsupported shell variable name".** A project, profile, or skill
  variable, Secret or not, is named `ENV`, `BASH_ENV`, `UID`, `EUID`, `PPID`, `SHELLOPTS`,
  `BASHOPTS`, `BASH_VERSINFO` or `SAM_OIDC_TOKEN`, so every `exec_with_secrets` call fails. Rename
  it.
- **The output says `environmentMode: legacy`.** The workspace's environment predates the Secret
  setting: it started before your instance updated, or the variable was marked Secret after it
  started. SAM also answers `legacy` when it can't read the workspace's environment files. Start a
  new chat, or, in a **Chat**, select **Sleep** and then send a message to wake it, to get
  placeholders.

## Details for agents

`exec_with_secrets` takes either `argv` (a literal command, without shell expansion) or `command`
with an explicit `shell` of `bash` or `sh`, plus `secretNames`, an optional absolute `cwd`, an
optional `timeoutMs`, an optional `waitMs`, and an optional `idempotencyKey`:

```json
{
  "argv": ["python3", "deploy.py"],
  "secretNames": ["SERVICE_TOKEN"],
  "cwd": "/workspaces/my-project",
  "timeoutMs": 60000,
  "waitMs": 7000,
  "idempotencyKey": "deploy-attempt-1"
}
```

The call returns a job ID. With `waitMs` it waits up to that long for the command to finish, so a
quick command returns its result in one call; `exec_with_secrets_status` takes `waitMs` too. The wait
is capped at half of `WORKSPACE_TOOL_TIMEOUT_MS` (7.5 seconds by default) and at the VM agent's
`SECRET_EXEC_MAX_WAIT_MS` (8 seconds), and it never stops the command. If the status is still `running`, poll `exec_with_secrets_status` until the result is
final. Use `exec_with_secrets_cancel` to stop a job (then poll until it reports the end). Reuse an idempotency
key only to retry the identical request. Output is kept to 64 KiB per stream by default (`SECRET_EXEC_OUTPUT_BYTES`), from the beginning.

Each job is a new non-interactive process: exports, aliases, functions, activated
environments, and the agent shell's current directory don't carry over, so source any setup the command
needs. Environment overrides are for non-secret values. `ENV`, `BASH_ENV`, `UID`, `EUID`, `PPID`,
`SHELLOPTS`, `BASHOPTS`, `BASH_VERSINFO` and `SAM_OIDC_TOKEN` can't be selected or overridden, and a managed variable
with one of these names makes every call fail. The container needs Bash and `setsid`; without them
the job fails rather than SAM replacing the container.

Cancelling stops the command's process group, but anything it started outside that group, such as
containers from `docker compose up -d`, keeps running. Stopping the session or workspace cancels its
jobs. If the VM agent stops, unfinished jobs end (`cancelled` after a clean shutdown, `interrupted`
after a crash) and are never re-run automatically.

Starting or restarting an agent fetches its environment from SAM each time. If that request fails,
the start fails and can be retried, rather than falling back to cached values that might hold real
secrets.

### GitHub access

Add `github` to run a command with a GitHub token. `write` requires an `idempotencyKey`, so a retried
call can't repeat the change:

```json
{
  "argv": ["gh", "pr", "comment", "12", "--body", "Fixed"],
  "secretNames": [],
  "github": { "access": "write" },
  "idempotencyKey": "comment-pr-12-fixed"
}
```

The command gets `GH_TOKEN` and `GITHUB_TOKEN`, and `git` inside it uses the same token for
`https://github.com`. If the project has a stored variable called `GH_TOKEN` or `GITHUB_TOKEN`, the
new token replaces it for that command; naming either in `secretNames` or `env` is an error. The
output shows `[REDACTED]` wherever the token, or the form git sends it in, appears.

The agent's shell has no GitHub token of its own. `GH_TOKEN` there is a placeholder, so `gh` in the
shell fails with an authentication error, while `git fetch` and `git push` work. (A VM workspace
created before this change keeps signing `gh` in through Git until it is recreated.) A `GH_TOKEN`
variable you set for the project, profile or skill replaces the placeholder; leave **Secret**
unticked if it has to work in the shell.

### Requesting and listing secrets

`request_secret` takes a `name` (`[A-Za-z_][A-Za-z0-9_]*`), a `reason` shown on the card, and an
optional `ttlSeconds` for the stored value. It returns at once with the request's ID, status and
deadline; it never returns or accepts a value. End the turn or keep working: when the request is
supplied, declined, or expires, the agent's chat gets a notice naming the request and the variable,
and the agent then runs `exec_with_secrets` with that name. The call fails for a reserved name, a name
the session's profile or skill already sets, or when the chat already has the maximum number of open
requests. It needs a task-backed session.

`list_runtime_env` (also `workspace_read` with `method: "runtime_env"`) lists the variable names this
session can use, without values: for each, whether it is a Secret, where it is set (`project`,
`profile` or `skill`), which lower scopes it overrides, when it expires, and, for values supplied
through a request, who supplied them and a short excerpt of the requesting agent's reason (written by
an agent, so treat it as untrusted). Expired values are left out. A `reason` is limited to 1,000
characters.

## Use a short-lived identity instead of a stored key

Some services can trust SAM itself instead of a key you store, for example a cloud provider or a
vault that accepts OpenID Connect tokens. Ask the agent to run the command with
`exec_with_secrets` and an `oidc` audience; the command gets a short-lived `SAM_OIDC_TOKEN` that
says which project, profile and chat it comes from, and you don't store a secret at all. Setting up
the trust on the other side is up to you: see [Workload identity](/docs/guides/workload-identity/).
