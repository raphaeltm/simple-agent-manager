---
title: Chat Features
description: Answering an agent's permission requests and questions, reading the conversation, message actions, the session tool rail, file browsing, tool activity cards, diagrams, conversation forking, finding past conversations, voice input, and text-to-speech in SAM's chat interface.
---

SAM's project pages are chat-first interfaces where you interact with AI coding agents in real-time.

The conversation is in the middle. The [session list](#switching-between-chats) is on the left, sorted so chats that need you come first, and the [tool rail](#the-session-tool-rail) is on the right. On a phone the session list opens from the button at the right end of the app bar.

For private coordination across projects, enable the optional [SAM account assistant](/docs/guides/sam-assistant/). Its account conversation is separate from these project-visible coding sessions.

## Attach Files to a Message

Use the paperclip, paste an image or file, or drag files onto the message input. Pasting 4,000
characters of text or more turns it into a text-file attachment (`pasted-….txt`); shorter text stays
in the input.

Files upload while you compose. Each one appears above the message input: an image as a thumbnail,
anything else as a card: text files with their line count and size, other files with their type and
size. A PDF up to 10 MB also shows its first page and page count, a video a frame and its length,
and an audio file its length; other types show a file-type icon. A paste shows its first line and how many lines it has, so two pastes are easy to
tell apart. A ring or bar shows upload progress.

Tap an attachment to check it before you send. Images open fitted to the panel (switch between
**Fit to panel** and **Actual size (1:1)**), videos play, and text files show numbered lines with a
**Wrap** toggle. Very large text shows its
first 2,000 lines or 256 KB, and the agent still gets the whole file. For a paste, **Edit in message**
moves the text back into the input. Other file types show their type and size. Use the arrows to step
through attachments, and **Remove** to drop one.

Previews read the copy on your device, not the upload, so they work while a file is uploading and after
an upload fails. A file that is empty or larger than the per-file limit is not uploaded. It still
appears, with the reason in red in place of its size (for example **Larger than the 50 MB limit**),
so you can see which file it was. Select **✕** to remove an attachment. A failed attachment blocks sending until you remove it. You can send files with no text;
the agent is asked to read them.

The agent receives the files only when you send the message, together with each file's exact path in
its workspace. You can attach files to a sleeping chat without waking it; sending the message wakes
it, and the files are delivered once it's up.

If the files cannot reach the workspace, **Not delivered** appears on that message. For an
existing chat or an inbox reply, SAM retries temporary transfer failures a bounded number of
times before showing this state. A new chat's first message shows the same label if its file
transfer fails during startup. The agent is not started with a prompt whose files failed to
transfer. A file card in the chat is a retained copy, not a
delivery confirmation. **Delivery unconfirmed** means SAM cannot determine whether the prompt
reached the agent and will not automatically send it again.

After you send, the files stay under your message as thumbnails and cards, pictures first
(`SentAttachments`, `apps/web/src/components/sent-attachments/SentAttachments.tsx`). A sent card
shows less than the one above the message input: no line count or paste preview, no audio length,
and a picture or PDF over 3 MB is a card with a file-type icon. Tap one to open it again: a picture
(PNG, JPEG, GIF, WebP or AVIF), a video, an audio recording or a PDF opens in a viewer, up to the
inline preview limit (50 MB by default). Any other type, including SVG, HEIC, BMP and TIFF
pictures, is offered as a **Download** (`sentViewerKind`,
`apps/web/src/components/sent-attachments/sent-file.ts`).

SAM keeps a copy of each file with the chat for this (`keepChatAttachments`,
`apps/api/src/services/chat-attachments.ts`), so it works after the upload itself has expired, and
for anyone who can read the chat. Keeping a copy and delivering the file to the agent are separate
steps: a copy that could not be made does not stop the message, and a missing copy says nothing
about whether the agent received the file. A file sent before SAM kept copies, or one whose copy
could not be made (it is tried twice), opens as **No longer available** with no download. A first
message sent before SAM kept copies lists no files. Deleting the project deletes its copies; that
cleanup runs once (see
[R2 object lifecycle retention](/docs/reference/configuration/#r2-object-lifecycle-retention)).

Limits: up to 20 files and 200 MB per message, and 50 MB per file. Any file name is accepted: SAM
renames the file to safe characters before it uploads, so the agent sees the new name. Accents are
dropped, and each run of spaces or symbols becomes one `_`, so `CleanShot 2026-11-04 at
12.22.51@2x.png` arrives as `CleanShot_2026-11-04_at_12.22.51_2x.png`. Names longer than 255
characters are shortened, keeping the extension. Someone a chat is
[shared with](/docs/guides/collaboration/#share-a-chat) can attach files too, while their access
lasts; the files are their own uploads and go only into that chat's workspace.

## Real-Time Streaming

Agent output streams directly to your browser via WebSocket. You see code being written, terminal commands executing, and the agent's thought process as it happens — no waiting for a complete response.

## Sending a Message While the Agent Works

While the agent is in the middle of a turn, a small chip on the left of the bar above the message
box (the bar with the red **Interrupt** button) shows how your next message will be delivered. Tap
it to switch between the two; the message box's placeholder also says which one is selected:

- **Steer** (the default) adds your message to the turn the agent is running, without stopping
  it. The agent picks it up at its next step, so it may finish the step it is on first. Use it to
  correct course ("use tabs, not spaces") without throwing away the work in progress. If the agent
  can't take it, it is sent as the next message instead, and the message says so.
- **Queue** sends your message after the current turn finishes, as the agent's next prompt.

To stop the turn instead, select **Interrupt**. The chip goes back to **Steer** when the turn ends.
A message with files attached always queues, because a steer carries text only: the chip shows
**Queue** and can't be switched while files are attached.

A message you send with **Steer** shows what happened to it underneath:

| Label                     | Meaning                                                                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Steering…**             | SAM is handing it to the agent.                                                                                                                                                                               |
| **Added to current turn** | The agent's runtime took it into the running turn. This doesn't mean the agent has read or acted on it yet.                                                                                                   |
| **Sent as next message**  | It couldn't join the turn, so SAM queued it as the next prompt instead. The label says why: the turn had already ended, the agent was asleep, or the agent can't take messages mid-turn.                      |
| **Delivery unconfirmed**  | SAM couldn't confirm whether the agent got it (for example, the agent restarted at that moment). SAM won't send it again, because a duplicate could repeat work; resend it if the agent didn't respond to it. |
| **Not delivered**         | It never reached the agent.                                                                                                                                                                                   |

Steering works with Claude Code, SAM OpenCode and verified Codex builds. Claude Code's ACP adapter
hands your message to the agent between tool calls rather than cancelling the tools it had queued
(adapters before 0.117.0 cancelled them, and Claude Code then told the agent you had asked it to
stop, so SAM queues for those instead). A steer that arrives while a long command runs joins the turn when
that command finishes. To actually stop the agent, use the stop button. Codex steers through SAM's Codex runtime,
which every Codex chat and task uses unless its agent profile sets `SAM_CODEX_C2_CANDIDATE=0` (use
that only for a devcontainer the runtime can't run in: it needs x86_64 and Node 22 or newer). When
the agent can't steer, the chip shows **Queue** while it works and can't be switched; hover it to
read why ("this agent can't take messages mid-turn"). Hosts without the current steering safety
support also queue messages until refreshed, including Codex and OpenCode sessions. The message's
label says when it was sent as the next message. A sleeping chat is never woken just to steer it: the message queues and wakes the
chat as usual.

## When the Agent Needs You

Sometimes an agent stops and waits for you. It wants permission before it runs a command or edits a
file, it has a question only you can answer, or a tool it uses wants you to open a page in your
browser. Each request appears as a card in the chat — a permission request under the step it's
about, a question or a link at the end of the chat — and the chat is marked **Needs input** in the
session list. The agent is paused until you answer. An agent can also ask you for a secret, such as
an API key, through a card with a secure field: see
[Let the agent ask you for a secret](/docs/guides/secret-execution/#let-the-agent-ask-you-for-a-secret).

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/chat-permission-request-mobile.png 2x" />
  <img
    src="/images/docs/chat-permission-request.png"
    alt="A chat where the agent is waiting for permission. The user asked it to fix flaky checkout tests, and the agent replied that it will run the test suite. Under its running &quot;npm test&quot; step, a card titled &quot;npm test&quot; has a &quot;Permission needed&quot; badge and a countdown of about two hours, and three buttons supplied by the agent: &quot;Yes&quot;, &quot;Yes, and don't ask again for npm commands&quot;, and &quot;No&quot;. On a wide screen, the session list beside the chat marks it &quot;Needs input&quot; in amber; the other chats in the list carry no status label."
  />
</picture>

For every kind of request:

- **Only the person who started the chat can answer**, plus anyone they
  [shared the chat with](/docs/guides/collaboration/#share-a-chat). In a
  [shared project](/docs/guides/collaboration/), other members see that the agent is waiting, but
  not what it asked or what was answered.
- **You get one notification per request**, a push titled **Permission needed**, **Input needed**
  or **Link to open**, sent to the person who started the chat. It opens the request in your
  [Inbox](/docs/guides/inbox/): permissions can be answered there, while forms and links open the
  chat with **Answer in chat**. The session list also marks the chat **Needs input**; on a phone,
  open the list with the chat list button at the right end of the app bar.
- **You don't have to stay on the page.** A request waits in SAM, not in your browser tab, so you can
  answer later or from another device until its deadline, which the card shows. Meanwhile a VM
  session stays awake, so its machine keeps running, billed to your cloud account if it's yours. If
  nobody answers in
  time, the request ends — the card says it expired or was cancelled — and the agent is told no, so
  the action it asked about does not happen. Send a message to tell the agent how to carry on. (A
  **Task** may have gone to sleep by then; your reply wakes it, still as a Task.)
- **Answer on the card, not in the message box.** A message you type waits until the agent's turn
  ends, and the turn can't end until the card is answered or expires. To stop the agent instead,
  select **Interrupt** (the red button above the message box); the card then says **Request
  cancelled**.
- **After you answer**, the card says your answer is saved, then that it was delivered to the agent.
  If your connection dropped as you answered, select **Retry answer** (or **Check receipt**) on the
  card: it sends the same answer again, so it can't count twice. If the card says delivery is
  unconfirmed, or that the request was interrupted because the agent stopped first, check whether
  the agent carried on. If it's still waiting, select **Interrupt** first, then send your decision as
  a message.
- **A chat that sleeps can still ask when it wakes**, as long as it could ask when it started. Older
  chats may not have their settings recorded; see
  [After a chat wakes from sleep](/docs/guides/agents/#after-a-chat-wakes-from-sleep).
- **Waiting for you is not a stall.** SAM's check for stuck agents leaves a chat alone while a
  request is open, until its deadline. If the request expires, the agent is told no, so send a
  message saying how to continue.

:::note[Self-hosted instances]
These requests are off until an operator turns them on — see
[Let agents ask in chat](/docs/guides/self-hosting/#let-agents-ask-in-chat). Until then no card
appears: whatever the agent asked to do is refused on the spot, which can look as though the agent
stopped for no reason.
:::

### Permission requests

Whether an agent asks before acting depends on its
[permission mode](/docs/guides/agents/#permission-mode). Agents start in **Bypass Permissions**,
which rarely asks (a few agents, such as Amp and Gemini CLI, ask on their own anyway). In **Manual**
mode the agent
asks before it runs commands or changes files, and in **Plan Mode** Claude Code asks you to approve
its plan before it changes anything.

The card is titled with what the agent wants to do — for a command, the command itself — and its
buttons are the agent's own choices. For a Claude Code command they are usually:

- **Yes** runs it this once.
- **Yes, and don't ask again for …** runs it and lets similar commands, named on the button, run
  without asking from then on in this chat's workspace.
- **No** refuses. The agent is told you said no and carries on without it.

If the agent asks about every command and you didn't choose that, its mode was probably saved as
**Manual** earlier — see
[An agent asks when you don't expect it](/docs/guides/agents/#an-agent-asks-when-you-dont-expect-it)
— or the project's
devcontainer runs as `root`, where Claude Code
[refuses Bypass Permissions](/docs/guides/agents/#claude-code-asks-even-in-bypass-permissions). In
the meantime, **Yes, and don't ask again for …** stops it asking about that kind of command.

A plan approval is titled **Approve Plan** and asks how to continue — for example **Yes, and use
auto mode** or **Yes, manually approve edits** — or offers **No, keep planning**. A permission request
waits up to two hours in a session labelled **Chat** in the session list, and up to 30 minutes in
one labelled **Task**.

### Questions

When an agent needs a decision — which of two designs to build, say — it can ask with a short form:
choices to pick from, short text, numbers, or yes/no. Fill it in and select **Send answer**. Claude
Code's multiple-choice questions arrive this way, each with an **Other** box for an answer of your
own. **Decline** tells the agent you're skipping the question. A question waits up to two hours.

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/chat-agent-question-mobile.png 2x" />
  <img
    src="/images/docs/chat-agent-question.png"
    alt="An &quot;Agent question&quot; card in the chat, with its deadline under the title. The agent asks &quot;Where should uploaded receipts be stored?&quot;. A &quot;Storage&quot; dropdown has &quot;R2 bucket (Recommended)&quot; selected, with that option's description below it, and an empty &quot;Other&quot; box follows for an answer of your own. At the bottom are &quot;Send answer&quot; and &quot;Decline&quot; buttons."
  />
</picture>

Questions appear only in sessions labelled **Chat** in the session list — see
[Chat or Task](#chat-or-task).

An agent can also file an item in your [Inbox](/docs/guides/inbox/#what-agents-file) with its
`inbox_write` tool (or ask with `request_human_input`, which files a blocking question). This works
in a **Task** too. The item appears as a card in the conversation as well, marked with where it
stands: **Agent paused on this** for a question the agent is stopped on (every
`request_human_input` question), **Needs your answer** for one it keeps working through, or
**Waiting for your review** for a review, or **New result** for a result (the answer or
finished work you asked for). Once it is settled the card reads **Answered**, **Reviewed**,
**Done**, **Archived**, **Withdrawn by the agent** or **Expired**. Answer it on the card or in your Inbox: it is the same
record wherever you answer it.

### Links to open

Some tools — usually an [MCP server](/docs/guides/mcp-servers/) you connected — need you to sign in
or approve something on their own website. The card, titled **External service request**, shows
where the link goes. Select the **Open …** link to visit it in a new tab and finish there, then come
back and select **Continue after opening** so the agent carries on. That button only becomes
available once you have opened the link, and if the page reloads while you're away — common on
phones — select the link again first. **Decline** tells the agent you won't.

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/chat-external-link-request-mobile.png 2x" />
  <img
    src="/images/docs/chat-external-link-request.png"
    alt="An &quot;External service request&quot; card. It says that Northwind CRM needs you to approve access before the agent can read your customer records, shows &quot;Destination: mcp.northwind-crm.com&quot; and an &quot;Open mcp.northwind-crm.com&quot; link, and has two buttons: &quot;Continue after opening&quot;, which stays unavailable until you open the link, and &quot;Decline&quot;."
  />
</picture>

SAM never opens a link by itself, and it shows only `https://` links to a named host — never
`localhost`, an IP address, or a link with a password in it. Opening
the link doesn't prove the sign-in worked. If the service reports back, the card says **The external
service reported completion**; many services don't, so the card can say completion is unconfirmed
even when it succeeded. A link request waits up to 10 minutes, and like questions it appears only in
sessions labelled **Chat**.

A tool whose sign-in has to return to `localhost` can't finish from a SAM session, so SAM refuses
it and the chat says **This sign-in flow requires a local callback that this session cannot
complete**. Connect that service another way — see
[When a server needs sign-in](/docs/guides/mcp-servers/#when-a-server-needs-sign-in).

### Chat or Task

Each session is labelled **Chat** or **Task** in the session list. A **Task** can ask for
permission, but not ask questions or send links. Which you get depends on what you start it with:

- An [agent profile](/docs/guides/agents/#agent-profiles) whose runtime is
  [Instant](/docs/guides/instant-sessions/) gives a **Chat**, unless you attach a file and also pick
  a skill set to **Task**. [Starting work on an idea](/docs/guides/ideas/#start-work-on-an-idea)
  no longer forces a **Task**: the sheet runs the profile and skill you chose, and says which of the
  two you will get before you press the button.
- On a VM, a profile whose **Task Mode** is **Conversation** gives a **Chat**; profiles you create
  with **Chat and explore** in the chat input are set that way. With **Task Mode** left at
  **Default**, a profile whose **Workspace Profile** is **Lightweight** does too. If you also pick a
  skill, the skill's **Task Mode** decides instead, and new skills are set to **Task**.
- Anything else gives a **Task**.

The difference is how the session ends:

- **A Task** works on its own until its agent reports the work complete (SAM tells it to push its
  branch first), or until you select **Complete** in the tool rail. Then it goes to sleep, and when
  the agent reported it complete, you're notified. A follow-up message wakes it again, still as a
  Task.
- **A Chat** stays open for your next message, and its agent never marks it complete. It goes to
  sleep when idle (your next message wakes it), and you're done with it when you **Archive** it.

SAM doesn't commit, push, or open a pull request for either one. Ask for a pull request in your
message, or add the request to the profile's **System Prompt (append)**; see
[Where the work lands](/docs/guides/idea-execution/#where-the-work-lands). For build-and-ship work,
use a VM profile whose **Task Mode** is **Task**, such as one you create with **Build and open PRs**
and **Cloud VM**: its agent works through to the end and pushes its branch before it finishes, and
a script or another agent can wait for it to finish. Choosing **Build and open PRs** sets that up;
it doesn't add an instruction to open pull requests, so ask for one.

## Reading the Conversation

Your own messages sit in bubbles on the right. The agent's replies have no bubble: they lie on the
conversation at its full width, so tables, code and long links have room, especially on a phone. On
a wide screen the replies stop at a comfortable reading width.

### Showing only the conversation on a phone

On a phone, the button with two outward arrows at the bottom right of the conversation (**Show
only the conversation**) hides
everything else: the app bar, the chat's title and status, the tool rail and the message box slide
away, and the conversation fills the screen. If a message is being read aloud, its player stays so
you can pause or stop it. Select the button again (now two inward arrows) to
bring them back, for example to reply. Leaving the chat or turning the phone to a wider layout
brings them back too. The button doesn't appear on wider screens, where
[Focus Mode](#focus-mode) collapses the sidebars instead.

## Message Actions

Once a message has finished arriving, small icon buttons appear under it:

- **Info** (an _i_ in a circle) shows when the message was sent and how many words and characters it
  has.
- **Read aloud** (a speaker) plays an agent reply as audio — see
  [Text-to-Speech Playback](#text-to-speech-playback).
- **Copy** (two overlapping squares) copies the message as written, Markdown included.
- **Comment** starts a comment on the message that everyone in the project can read; select some
  text first to comment on just those words. See
  [Comment on a chat](/docs/guides/collaboration/#comment-on-a-chat).

Your own messages have **Info** and **Copy** too, so you can pick up a prompt you wrote earlier and
reuse it.

## The Chat Header

The bar above the conversation names the chat and shows its state at a glance.

**On a wide screen** the title sits above a row of small chips:

- **State and workspace**, in one chip: for example **● Active · Full** (a full devcontainer) or
  **● Sleeping · Lightweight**. If the project's devcontainer failed to build, an amber **Recovery
  container** chip appears instead; hover it for what that means, and see
  [Recovery is in progress](/docs/guides/session-troubleshooting/#recovery-is-in-progress) for what to do.
- **Usage**, for example **Claude 15% · 17%**: how much of the account's limits this chat's agent has
  used. It adds **rejected** only while the provider is refusing prompts. See
  [Usage limits](/docs/guides/agents/#usage-limits).
- **Who started it**, only when that was someone else in a [shared project](/docs/guides/collaboration/).
- **Forwarded ports**: the first one opens the app your agent is running; **+N** shows the rest.

Unresolved comments are counted on **Comments** in the tool rail, not in the header.

**On a phone** the header is a single row: a coloured dot for the chat's state, its title, a
comments chip when there are unresolved comments, and the first forwarded port. Tap the title (or
**Details** in the tool rail) to open the chat's info sheet, with every chip, every port, the
**Public ports** switch and the chat's details, including its
[workload identity](/docs/guides/workload-identity/). Close it with ✕ or by tapping outside it.

<img
  src="/images/docs/chat-session-info-sheet-mobile.png"
  alt="A chat's info sheet open on a phone, over the chat. It shows the title Explain the checkout request path with an Active chip, the initial prompt, copyable task, session and workspace references, the run (Claude Code, Conversation, Running, In progress, 1h 4m) and a collapsed Workload identity (OIDC) section. The chat-list button behind it carries an amber 1."
  width="320"
/>

**Public ports** (under the header on a wide screen, in the info sheet on a phone) appears once the
agent's workspace is serving a port. Off, opening a forwarded port's link needs you to be signed
in to SAM. On, anyone with the link can open it, which is handy for showing a preview to someone
without a SAM account. The setting belongs to the chat's workspace.

## The Session Tool Rail

Most of what you can do _to_ a session — rather than _say_ to it — lives in the **tool rail** down
the right edge of the chat. It is the same rail on desktop and mobile, and it is where most of the
features on this page are opened from. (The session's lifecycle controls — Interrupt, Sleep,
Archive — and the agent's plan sit in the dock just above the composer instead, because they act on
the conversation you are in rather than opening something beside it.)

| Tool            | What it opens                                                                                                                                                                                                                                                                                                                                                      | When it appears                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Files**       | The workspace file browser — [File Browsing](#file-browsing)                                                                                                                                                                                                                                                                                                       | While the session is live and has a workspace, for its owner and people it is [shared with](/docs/guides/collaboration/#share-a-chat) (limited to the repository folder for them) |
| **Git**         | Uncommitted changes in the workspace                                                                                                                                                                                                                                                                                                                               | Same as **Files**                                                                                                                                                                 |
| **Timeline**    | A jump list through the session's history                                                                                                                                                                                                                                                                                                                          | Always                                                                                                                                                                            |
| **Related**     | The ideas, library files and pull requests this chat is related to; see [Related work](#related-work)                                                                                                                                                                                                                                                              | Always                                                                                                                                                                            |
| **Resources**   | CPU, memory, disk and network history, and out-of-memory kills — [Session Resource History](/docs/guides/session-resources/)                                                                                                                                                                                                                                       | Always                                                                                                                                                                            |
| **Automation**  | What this chat waits for, and what is set to message it — [Scheduled actions](/docs/guides/scheduled-actions/)                                                                                                                                                                                                                                                     | Always                                                                                                                                                                            |
| **Commands**    | The commands you approved for this chat, their recent runs, and a proposal waiting for your review — [Approve commands for a chat](/docs/guides/secret-execution/#approve-commands-for-a-chat)                                                                                                                                                                     | When the chat has approved commands, a proposal or earlier runs; amber when a proposal waits for you                                                                              |
| **Comments**    | Comment threads on this session. Unresolved threads show as a dot in icons mode and a count in labels mode; the marker turns amber when a thread is waiting on you                                                                                                                                                                                                 | Always                                                                                                                                                                            |
| **Receipt**     | Where the run's time went, what it produced and what slowed it down — [Run Receipt](#run-receipt)                                                                                                                                                                                                                                                                  | When the session has a task                                                                                                                                                       |
| **Share**       | Who else can drive this chat and until when, with controls to add, renew or revoke — [Share a chat](/docs/guides/collaboration/#share-a-chat)                                                                                                                                                                                                                      | Always; only the owner and people it is shared with can change it                                                                                                                 |
| **Retry**       | Start a new chat with the original task prompt — [Retrying a Session](#retrying-a-session)                                                                                                                                                                                                                                                                         | When the session has a task, unless the chat has expired                                                                                                                          |
| **Fork**        | Start a new chat that can read this one — [Conversation Forking](#conversation-forking)                                                                                                                                                                                                                                                                            | When the session has a task                                                                                                                                                       |
| **Report**      | File a problem report — [Reporting Issues](/docs/guides/reporting-issues/)                                                                                                                                                                                                                                                                                         | When the deployment has reporting configured                                                                                                                                      |
| **Complete**    | Mark the task complete                                                                                                                                                                                                                                                                                                                                             | When the session has a task that has started and is not already finished                                                                                                          |
| **Cancel task** | Cancel a task that has not started yet, so it never starts (for example one waiting for a provider limit reset)                                                                                                                                                                                                                                                    | Instead of **Complete**, when the task has not started                                                                                                                            |
| **Details**     | The account the agent ran on and what chose it (for example **chosen for this chat**), its **Configuration** after every override (Model, Effort, Permissions, Skill), session identifiers and the infrastructure it ran on — [details](/docs/guides/agents/#using-another-account-for-one-profile). On a phone it opens the [chat's info sheet](#the-chat-header) | Always                                                                                                                                                                            |

![The session tool rail in icons-and-labels mode, listing Files, Git, Timeline, Related, Resources, Automation and Comments, then Share, Receipt, Retry and Fork after a divider, with Report, Complete and Details pinned at the bottom.](/images/docs/session-tool-rail.png)

**Files** and **Git** need a linked workspace and a live session, so they disappear once the
session sleeps or stops. Someone the chat is shared with sees them too while their access lasts,
limited to the repository folder; other members don't. Everything else stays, which matters:
inspecting resources, reading the timeline, or reporting a problem is usually something you want to
do _after_ a session has ended.

The rail is grouped by what each tool acts on: the workspace and its history at the top, the task
behind the session in the middle, and cross-cutting actions pinned to the bottom so they stay
reachable however long the top group grows.

### Changing How Much of the Rail You See

The chevron at the top of the rail cycles it through three modes:

1. **Icons** (the default) — a narrow strip of glyphs.
2. **Icons and labels** — wider, with each tool named. Worth switching on while you learn the rail.
3. **Hidden** — collapsed to a labelled **Tools** tab on the right edge; click the tab to bring it back.

Your choice is remembered in the browser, per device.

## Related Work

SAM keeps track of what a chat touches, and **Related** in the tool rail shows it: the ideas the
agent worked on, the library files it added or read, and the pull requests it opened. Each row
says how the chat is related in plain words, and opens the thing it names — the idea page, the
pull request on GitHub, or, for a file, a preview over the chat. Closing the preview takes you back
to the panel.

| Words you'll see                        | What happened                                                   |
| --------------------------------------- | --------------------------------------------------------------- |
| **Working on**, **Created**, **Edited** | The chat is the work on that idea, wrote it, or changed it      |
| **Read**, **Discussed**                 | The idea came up, but the chat is not the work on it            |
| **Uploaded**, **Replaced**              | The chat added that library file, or wrote a new version of it  |
| **Viewed**                              | The chat read the file                                          |
| **Linked**, **Related**                 | Someone — a person or an agent — connected the two deliberately |

Pull requests are the exception: a pull request row shows its number and its state rather than a
relation, because SAM links a chat to a pull request through the task that opened it rather than
through a word.

A count next to a group is occasionally shown as `12+`. That means SAM stopped counting rather
than guess: the lists are read within a bounded budget, so when a chat has more linked work than
one read covers, the number it can prove is a minimum. The same `+` appears on the **Related**
badge in the rail.

Two of these also surface without opening the panel:

- **The idea the chat is about** appears as a chip in the chat header's chip row:
  **Working on** and the idea's title, or **Discussing** for a chat that talks an idea through.
  Tap it to open the idea.
- **View PR**, in the session's **Details** panel, shows the pull request's number and its state
  — Open, Draft, Merged or Closed — with its checks when SAM knows them. The state comes from
  SAM's own record of the pull request, so a brand-new pull request shows as a plain link until
  SAM has looked at it.

Most links are recorded as the work happens, so there is nothing to maintain by hand. An agent
can also connect something deliberately when the work happened elsewhere — see
[How work gets linked](/docs/guides/ideas/#how-work-gets-linked).

## Run Receipt

**Receipt** in the tool rail opens one task's run receipt: a side panel on desktop, a full sheet on a
phone. It is built from records SAM already keeps (`runReceipt`,
`packages/operations/src/insights-receipt.ts`), and it says when it has nothing to measure from
rather than guessing.

![The Receipt panel open beside a chat on a desktop. It reads Merged, PR #2771 · CI passed · first push failed · 42m, with a link to the pull request. Where the time went is a coloured bar with Waiting for a machine 40s, Setup 3m 10s, Agent working 21m, Waiting on a person 8m 20s and CI 9m. Tiles show Tokens 2.6M including 2.2M cache, Account Work API key, Peak memory 3.1 GB of 4.0 GB requested, and Tool calls 186. Tokens by model lists claude-opus-5-5 at about $3.98 and claude-haiku-5-5 at about $0.14, then about $4.12 estimated at SAM's model prices.](/images/docs/run-receipt.png)

- **Outcome**: the pull request the run opened, whether it merged, the state of its checks on
  the latest commit, and whether the first push passed CI (**first push passed** or **first push
  failed**, by the same rule as [Insights](/docs/guides/insights/)). Nothing is said while those
  checks run, or when SAM did not see the pull request from its first commit.
- **Where the time went**: a bar split into waiting for a machine, setup, agent working, waiting on
  a person (the agent's open questions and the inbox items it filed), and CI (from the agent's last
  message until the pull request's last check finished). While the run is live, the phases it has
  not reached read **not yet**.
- **Tiles**: tokens, the account the agent ran on (its name only for the person who ran it;
  everyone else sees which kind of account), peak memory against what the run requested, and tool
  calls by kind. A count with `+` is a floor: the run had more tool calls than one receipt reads.
- **Tokens by model**: the tokens the run used per model, split into fresh input, output, cache and
  reasoning (where the agent reports reasoning on its own). SAM never estimates tokens. They come
  from SAM's AI proxy when the run used it (it measures every model call), otherwise from the agent
  itself through the VM agent (`agent_run_usage`, `packages/operations/src/insights-run-usage.ts`):
  - Claude Code reports each turn, per model.
  - OpenCode reports each turn, credited to the session's model.
  - Codex reports its running total for the conversation, read from its session file.
  - Other agents report nothing, and the tile says **Not reported**.

  Background work Claude Code starts on its own between turns is not counted. A Codex thread's
  total is credited to the session's model. Tokens cover the whole chat, so every task in one chat
  shows the same totals. For an API-key account the list also shows spend, labelled as an estimate
  from SAM's model prices (cache writes are priced as input, so it reads low for Anthropic). Only
  the person who ran the session sees spend on their own personal key. Subscription accounts show
  tokens only. Admin → Settings controls `insights.runUsageMaxRowsPerSession` (default 256),
  the lifetime ceiling on new harness usage rows per chat across epochs, models, and credentials.
  Once full, new keys are refused; counters already recorded can still increase. Existing usage
  history is preserved. Refused reports mark the totals as incomplete: token counts show **+**,
  spend estimates say **At least**, and a run with no accepted usage says **Incomplete**.
  Raising the cap later does not clear this disclosure of previously lost usage.
  Insights Accounts marks affected reporting windows as incomplete; Agent setups warns when
  a selected run has incomplete token totals or comparisons. Complete measurements
  from SAM’s AI proxy take precedence over incomplete harness reports.

- **CPU**: the run's CPU per minute, with a marker on each minute in which the agent started tool
  calls, from the same history as **Resources**.
- **What slowed it down**: up to three items, largest first. A machine wait or setup is listed only
  when it was clearly slower than recent runs of the same skill (or profile) in the project. Time
  spent waiting for an answer, failing checks, and memory near the limit are listed too.

Admins can tune the receipt's limits under **Chat** in
[Admin settings](/docs/guides/admin-settings/#run-receipt).

## File Browsing

While chatting with an agent, you can browse the workspace's file system directly from the chat panel — no need to switch to a terminal.

### How to Use

- Open **Files** in the [session tool rail](#the-session-tool-rail) to navigate the file tree and view files
- Open **Git** to see status and diffs for what the agent changed
- Click file references in tool-call cards to jump directly to that file (expand the
  tool activity card first — see [Tool Activity Cards](#tool-activity-cards))

### What You Can Do

| Action         | Description                                        |
| -------------- | -------------------------------------------------- |
| **Browse**     | Navigate directories and view the full file tree   |
| **View**       | Read any file with syntax highlighting             |
| **Diff**       | View git diffs for changed files                   |
| **Git status** | See which files are modified, staged, or untracked |

## File Upload and Download

You can attach files to your chat messages and download files from workspace containers.

### Uploading Files

In a project chat, the paperclip attaches files to your next message; see
[Attach Files to a Message](#attach-files-to-a-message).

On a workspace's own page, the paperclip instead uploads files straight into the running workspace's
`.private` directory, and the page shows "Uploaded N files: …" (the agent isn't told, so mention the
files in your message). Those uploads allow up to 50 MB per file and 250 MB at a time, and file
names may only use unaccented letters (A–Z, a–z), digits, spaces, `.`, `_`, and `-`.

### Downloading Files

Click the **download** button on files shown in the file browser panel to download them from the workspace container.

## Image Viewer

When browsing files, images are rendered inline with a dedicated viewer:

- **Small images** (under 10 MB) load inline automatically
- **Medium images** (10–50 MB) show a click-to-load preview
- **Large images** (over 50 MB) offer a download link only
- Toggle between **fit-to-panel** and **1:1** zoom modes

Supported formats include PNG, JPG, GIF, SVG, WebP, and other common image types.

## Tool Activity Cards

A single agent turn often runs dozens of tools between two sentences of prose. To
keep the conversation readable, SAM folds a run of consecutive tool calls into one
compact **activity card** that simply states how many ran — for example
`7 tool calls`.

![A chat timeline: a user message, the agent's plan in prose, a single collapsed card reading "8 tool calls · 1 failed", then the agent's summary of what it found. The eight individual tool calls are hidden behind the one card.](/images/docs/chat-tool-activity-card.png)

- While the run is in progress the card shows a motion indicator plus the tool
  currently executing (`· running <its title>`) — or `· thinking…` while the agent reasons
  between calls, or `· working` when there is nothing more specific to name. When the
  run finishes the indicator settles, with no layout jump: a check mark if every call
  succeeded, a red ✗ if any of them failed.
- If any call failed, the card says so in text as well as colour — for example
  `7 tool calls · 2 failed`.
- A single tool call is folded too, into a `1 tool call` card.
- **Tap the card** to expand it into the individual tool-call cards, in order.
- **Tap an individual call** to load its output (diff, terminal output, or text).
  Output is fetched on demand, so a long run costs nothing until you ask for it.
- Expanded cards stay expanded while you scroll away and back.
- Thinking blocks that sit between tool calls are folded into the same card; they
  are not counted in the tool-call total.

Document cards are never hidden inside an activity card — a document the agent
chose to show you always renders on its own (see below).

Add `?tools=expanded` to a chat URL to open every activity card by default. That
is a debugging aid rather than a setting, and it is not remembered between visits.

## Document Cards

When an agent adds a file to the [project Library](/docs/guides/library/) or surfaces an existing one, the
chat renders a rich **document card** in the timeline instead of a plain tool
row. Cards appear for three agent tools:

- `upload_to_library` — the agent saved a new document (e.g. a written
  explanation or report) to the library.
- `replace_library_file` — the agent updated an existing library document.
- `display_from_library` — the agent pointed at a document that already exists,
  optionally with a short caption explaining why it's relevant.

Each card shows a tiered inline preview based on the file type:

- **Images** render as an inline picture.
- **Videos** render as a frame with a play mark and the video's length.
- **PDFs** show their first page as a small cover, with the page count beside the size.
- **Markdown** shows a clamped source preview with a fade.
- **Other types** show an icon with the file name, type and size.

A picture or PDF over 3 MB, or a video over 10 MB, shows its icon instead: nothing that large is
read for a card. It still opens in the preview.
The Inbox builds its Library file cards from the same parts, without the Markdown preview, and
shows pictures and videos on their own ([Inbox](/docs/guides/inbox/)).

Click a card to open the document full-screen. Markdown renders (switch between **Rendered** and
**Source**), images open in the image viewer, videos play with a seek bar, PDFs open in your
browser's own PDF viewer, and every file has a download button. A video your browser can't play,
or a file type with no preview, says so and offers the download instead. When SAM knows where the
file came from, the line under the file name says so, for example "Uploaded by _the chat that made
it_". Select it to see every chat that touched the file and every idea it belongs to. The same line appears when you open a file from
the project's library. It is absent for files with nothing linked, and it never guesses: the
chat named there is the one SAM recorded, not one the uploader claimed.

Because library files are stored durably, document cards keep working after the workspace is
gone — a card whose file was later deleted degrades to a "no longer in the library" note rather
than breaking.

Cards render the same way regardless of which agent produced them. Some agents
send a follow-up tool update that omits the document details, which used to
collapse the card into a bare tool row; SAM now recovers the details from the
original tool call, so a document an agent shares always renders as a card.

## Diagrams

Ask an agent to draw something — an architecture, a request flow, a state machine, a timeline — and
it can answer with a [Mermaid](https://mermaid.js.org/) diagram. A ` ```mermaid ` code block in a
chat message is drawn as a diagram once the message has finished streaming; while it streams you
see the source. You can write one in your own messages too.

![An agent's chat reply containing a rendered Mermaid flowchart: a checkout request goes from the browser to a rate limiter, which either answers 429 or passes it on to payments and then the ledger. The diagram sits under a Diagram header with copy, reset and expand buttons.](/images/docs/chat-mermaid-diagram.png)

In chat, each diagram has three icon buttons: copy its Mermaid source, reset the view, and expand,
which opens it full-screen. Drag to pan, and scroll or pinch to zoom. On a phone, a swipe that
starts on a diagram pans the diagram, so start the swipe above or below it to scroll the chat.

Markdown files show diagrams too, in the project library and the **Files** tab, as a plain picture
without those controls.

If a diagram has a syntax error you get a **Mermaid diagram error** card with the parser's message
instead; in chat it also has **Copy source** and **View source**. Ask the agent to fix the syntax.

Because agents write these diagrams, SAM draws them as static pictures: no scripts, no HTML, and
no links out of the diagram (the details are in
[Security](/docs/architecture/security/#agent-written-files-and-diagrams)). Two things follow for the diagrams
you ask for:

- **Labels are plain text.** Math (KaTeX), Venn diagram member lists, and the text icons in
  architecture diagrams need HTML labels, so their text does not appear.
- **A diagram's own settings are limited.** Its configuration — an `%%{init: …}%%` line or front
  matter — can still choose a theme, but it cannot switch HTML labels back on, add CSS, or change the
  font family.

## Voice Input

Click the microphone button to speak your message instead of typing. SAM transcribes your audio using OpenAI Whisper (via Cloudflare Workers AI).

**Limits:**

- Maximum audio file size: 10 MB
- 30 transcriptions per minute per user (`RATE_LIMIT_TRANSCRIBE`). Past that, the microphone
  briefly shows an error state (hover it on a desktop to read _"Too many requests. Please try again
  later."_) and that recording is not transcribed, so record it again after a short wait.

## Text-to-Speech Playback

Agent responses can be played back as audio. SAM uses Deepgram Aura 2 (via Workers AI) for natural-sounding speech synthesis.

- Audio is generated on-demand and cached in R2 for subsequent playback
- Configurable voice: `luna` by default (via `TTS_SPEAKER`)
- Maximum text length: 100,000 characters per synthesis
- Output format: MP3
- **Persistent player** — audio continues playing as you navigate between pages

### TTS Configuration

| Variable              | Default                  | Description                  |
| --------------------- | ------------------------ | ---------------------------- |
| `TTS_ENABLED`         | `true`                   | Enable/disable TTS           |
| `TTS_MODEL`           | `@cf/deepgram/aura-2-en` | Workers AI TTS model         |
| `TTS_SPEAKER`         | `luna`                   | Voice selection              |
| `TTS_ENCODING`        | `mp3`                    | Audio encoding format        |
| `TTS_MAX_TEXT_LENGTH` | `100000`                 | Max characters per synthesis |
| `TTS_TIMEOUT_MS`      | `60000`                  | Synthesis timeout            |

Voice input and server read-aloud need the Workers AI binding. On a runtime without it, a
self-host build whose entry installs the speech backend (`installSpeechEndpoints()` in
`apps/api/src/selfhost/speech/`) can send them to OpenAI-compatible speech endpoints its admin
configures; the Cloudflare Worker never installs it. Endpoint synthesis needs a base URL, model
and voice. Chunked endpoint read-aloud requires `TTS_ENCODING=mp3`; single-chunk output
can use other supported encodings; raw PCM is refused. `speech.synthesis.maxAudioBytes` caps the combined audio across all chunks of a request
(8 MiB by default); declared formats that differ from the requested encoding are refused before caching. Endpoint retries regenerate partial audio so changed model
or voice settings cannot mix chunks. `speech.transcription.maxResponseBytes` caps transcription
JSON responses before parsing (1 MiB by default). Endpoint synthesis admission uses an atomic
per-user database counter, bounded by `speech.synthesis.maxRequestsPerHour` even for concurrent
requests; unavailable counters refuse synthesis before calling the endpoint. Follow the
[single-box speech setup walkthrough](/docs/guides/self-hosting/#speech-endpoints-on-a-single-box-build)
for endpoint configuration. An installation with neither, or
with `TTS_ENABLED` set to `false`, reports that through
[`GET /api/config/platform-capabilities`](/docs/reference/api/), and the app hides the microphone
(and, for TTS, plays read-aloud through the browser's own speech synthesis) instead of showing a
control that fails.

## Conversation Forking

Fork and Retry both start a new chat linked to the one you're in, and both open instantly.

|                 | **Fork**                                                               | **Retry**                                                         |
| --------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Pre-filled with | An instruction to read the original chat, and its IDs                  | The original request                                              |
| The new agent   | Reads the original conversation, then does what you add                | Starts the request again from scratch                             |
| Use it to       | Try a different direction, or carry on from a chat that can't be woken | Run a failed or stopped request again, perhaps with another model |

Neither copies the original workspace's files: the new chat starts from your default branch in a
new workspace, and gets a new `sam/…` branch of its own unless it's an Instant chat without
attachments ([which chats get one](/docs/guides/instant-sessions/#what-happens-to-your-work)). Forking works for any chat, whether it started from an
idea, a task, or a quick question, and SAM records the new chat's parent. In a
[shared project](/docs/guides/collaboration/) you can fork or retry a teammate's chat too: the new
chat is yours, and runs on your own accounts.

An archived or expired chat also has a **Fork** box of its own; see
[Fork an archived or expired chat](#fork-an-archived-or-expired-chat).

### How to Fork

1. Open the chat you want to branch from.
2. Select **Fork** in the [session tool rail](#the-session-tool-rail).
3. The new-chat screen opens with the message box filled in: an instruction for the agent to read
   the previous chat with SAM's tools (`sessions_read` method `messages`, `sessions_read` method `search`), then the previous
   chat's title and its project, session, and task IDs.
4. Add what to do next at the end of the message, keeping the IDs, and send it. To build on what
   the original agent pushed, say so, for example "continue from the original chat's branch". If
   the original had a `sam/…` branch of its own
   ([which chats do](/docs/guides/instant-sessions/#what-happens-to-your-work)), the new agent can
   look it up from the parent task ID; otherwise, name the branch its agent pushed to.

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/chat-fork-composer-mobile.png 2x" />
  <img
    src="/images/docs/chat-fork-composer.png"
    alt="The new-chat screen after Fork. A banner reads &quot;Forking from: Add a CSV export to the orders page&quot;, with a close button. Below it, To names the profile, &quot;Build and test&quot;, and then comes the message box, scrolled to its end: the previous chat's IDs, then an instruction the user has added, &quot;Now add the same CSV export to the invoices page.&quot;"
  />
</picture>

### Fork an archived or expired chat

A chat that was archived, or whose saved workspace
[expired](/docs/guides/session-troubleshooting/#expired-saved-workspace), shows a **Fork** box where
its message box was: _"Fork into a new chat with retained history. The archived chat stays
unchanged. Prior workspace files are not restored."_ It's the quickest way to carry on:

1. Type what should happen next. If the project has more than one profile, check the one under
   **Agent**: it starts on the first profile in the list, not necessarily the one the original chat
   used.
2. Select **Fork**. SAM opens the new chat.

The new chat is always a **Chat**, linked to the original. SAM gives its agent the original's most
recent messages from you and the agent (up to 24,000 characters from the last 200 of them, with
tool calls, system messages and approvals left out and secrets redacted), plus the repository
and branch, and the commit SAM last saved if it still has one. You can read what the agent was given in the system message at the top of the new chat. The
original chat doesn't change, and its files aren't restored: the new chat starts from your default
branch, so tell the agent which branch to continue from.

Only the person who started the original chat gets the **Fork** box; anyone else in the project can
use **Fork** in the tool rail instead. If forking fails, your prompt is kept and selecting **Fork**
again repeats the same request, so it can't start two chats.

### Retrying a Session

**Retry** opens the new-chat screen with the original request filled in. If that request mentioned
a profile, the box also contains a note SAM added for the agent: a `---` line, then a line
starting `[SAM: The user mentioned`, down to `[End of mention context]`. Delete all of it before
you send. If SAM
can't load the original request, the message box says so and you can type it yourself. Retry isn't offered for a chat whose saved workspace has
[expired](/docs/guides/session-troubleshooting/#expired-saved-workspace); fork it instead.

### Before you send

- **Check the profile.** Fork and Retry use the profile shown in **To** above the message box, which isn't
  necessarily the one the original chat used. Picking another profile is how you retry with a
  different agent or model.
- **The ✕ on the banner** removes the link to the original chat. The text stays in the message box,
  and sending it starts an ordinary new chat.
- **How the new chat is labelled.** In the session list it's marked **⑂ from** and the start of the
  original's title, and its header shows **⑂ fork**. Once a chat has been forked or retried more
  than once, the new chats are numbered **↩ attempt 2**, **3**, and so on.

### Fork Limits

- Fork and Retry stop at a depth of 10, counting every fork, retry, and dispatched subtask in the
  chain (configurable via `ACP_SESSION_MAX_FORK_DEPTH`). Agents dispatching subtasks have their own,
  lower limit (`MCP_DISPATCH_MAX_DEPTH`, 3 by default).

## Finding Past Conversations

Two different tools answer two different questions:

- **"Which chat was that?"** Type in the **Search chats** box above the session list. It matches
  chat titles, session IDs, and who started the chat, among the chats loaded in the list (the 100
  most recently active, plus older awake and sleeping chats). It does not read messages, so for anything older, ask an agent.
- **"Where did we talk about…?"** Ask an agent in the project, for example: _"Search this
  project's chats for where we chose the retry limit, and tell me what we decided."_ Agents can
  search the text of every chat in the project — sleeping, stopped, and archived ones included.
  There is no message-search box in the app itself.

### Getting good results from agent search

- **Use a few distinctive words.** A search returns messages that contain _all usable_ words.
  Indexed search ignores the reserved words `AND`, `OR`, `NOT`, and `NEAR`; its other words match
  whole words, ignoring case, so `retry` does not find `retries` — ask for the forms you expect.
  Punctuation and quotation marks are ignored, so there is no exact-phrase search.
- **Leave out accents.** Accented letters in a search are dropped, but indexed chats are stored
  without accents, so `deploiement` finds "déploiement". Words in non-Latin scripts can't be
  searched yet.
- **The agent's latest replies may not be searchable yet.** SAM indexes a chat each time it goes to
  sleep, and again when it stops. Your own messages can be found straight away; the agent's replies
  become searchable at the next indexing pass. In a long chat that can take a few passes, because
  each pass indexes a bounded amount, oldest first.
- **Very old chats can be hard to find.** When a project runs short of storage, SAM removes the
  search index for chats that ended more than a week ago, and it never rebuilds it.
- **In a very large project, "nothing found" is not proof.** A search reads only the newest part of
  the project's history, then tells the agent what it did not cover; a search through archived
  history comes back in pages the agent works through until the search reports that it is complete.
  If an answer looks incomplete, ask the agent whether its search covered everything.

For how indexing, search windows, query limits, and archive paging work — the detail an agent or a
self-hoster tuning search needs — see
[Architecture → Message search](/docs/architecture/overview/#message-search).

## Session Lifecycle

Agent conversations and task sessions stay active until they complete, fail, or are explicitly stopped.

An idle timer is a resource-cleanup signal, not evidence that an agent succeeded. Before an idle
cleanup can stop a workspace or terminalize its task, SAM checks the task's runtime lifecycle. A
live runtime is preserved. Sleeping, waking, recovering, restoring, timed-out probes, probe errors,
and unknown runtime state are also preserved because they are inconclusive. Only a conclusively
dead runtime can be terminalized by the sweep, and that transition is recorded as `failed` with
diagnostic context rather than `completed`.

SAM also collapses platform-injected setup messages in the chat timeline. Those messages contain project instructions, task context, and policy that the agent received before it started. They remain available for debugging, but they no longer dominate the visible conversation.

### Messages from SAM

SAM puts other messages into a chat while it works: a subtask finished or failed, another agent sent a message, an approval was decided, a scheduled reminder came due, a GitHub trigger fired, the chat woke up, or SAM checked in on a quiet agent. Each one shows as a single quiet line with an icon and a plain sentence, such as **Subtask finished: Fix login redirect loop**, instead of the ID-heavy text the agent received. A green icon means something finished, a red one that it failed.

Tap the line to expand it:

- **Detail.** A sentence about what happened, when there is more to say.
- **Quoted text.** Words from outside SAM, such as another agent's message or an approver's note, appear in a quote marked **not written by SAM**.
- **Cards.** One card for each thing the message is about, up to eight. When more project updates arrive at once, failures come first and the line says how many are shown. A task card opens a quick look with the task's current status and summary, and **Open its chat**. Chat, idea and machine cards open those pages. Pull request and GitHub cards open GitHub in a new tab.
- **Show what the agent saw.** The exact text the agent received, IDs included.

System messages, such as a failed build or a wake that could not finish, use the same line: the first line of the message, with the full text under **Show full message**. A system message the workspace itself reported (for example a sign-in flow that needs a local callback) shows as **Report from the workspace**, with its text quoted, because the workspace's credentials are also available to the agent, so the agent could have written it. A context note you supplied when starting the chat (for example the CLI's `--context-summary`, or the summary carried into a forked chat) shows as **Context for this chat**, with your text quoted.

SAM writes these descriptions itself. A notice an agent tries to attach to its own message is dropped, so a line like this always comes from SAM.

### Sleeping and recovering sessions

Persistent chat sessions can sleep and recover on both [Instant and VM-backed runtimes](/docs/guides/instant-sessions/):

- **Sleeping.** The session went idle or you manually chose **Sleep** for an awake idle conversation-mode session with a workspace. If the agent is still in a turn when you ask it to sleep, SAM stops the turn first (ending the agent's process if it doesn't stop on its own), so a stuck agent can't keep the session awake. A VM that SAM created starts retiring when it is 24 hours old: its sessions then sleep as soon as their turn ends, and a turn still running 30 minutes later is stopped and slept. SAM writes a checkpoint, releases compute, and keeps the composer visible so sending a message wakes the same chat, with the same agent, model, and permission mode it started with (for chats started since 7 October 2026, and on a self-hosted instance only from v2026.10.08; older ones wake in Manual, see [After a chat wakes from sleep](/docs/guides/agents/#after-a-chat-wakes-from-sleep)). A message sent in the first minutes after it slept waits (up to an hour) until the old workspace has finished shutting down, then wakes it, usually within a minute or two of the shutdown. Your message, or a notification from another agent or a subscribed event, reaches the agent once the woken session has fully started.
- **Archiving a sleeping conversation.** Choose **Archive** in the dock and confirm when you are finished with the chat. This also works for sleeping VM conversations. SAM immediately requests deletion of your linked workspace and discards its restore snapshots once runtime deletion is confirmed. If cleanup is interrupted, retry Archive; SAM keeps deletion retryable without completing the conversation twice. Archiving a shared conversation does not delete another member's workspace.
- **Snapshots that keep failing.** If SAM cannot save a complete snapshot after a few tries (three, or 15 minutes, by default), it stops retrying and shuts the idle workspace down anyway, and the chat says what was kept. A VM session can fall back on an earlier snapshot: a complete one brings back everything it saved, and one that saved the repository's exact commit brings back the repository but not every other file. Otherwise SAM keeps only the conversation and any successful backups. Either way, changes made after the last successful snapshot can be lost, so push what you want to keep. [SAM could not save a complete snapshot](/docs/guides/session-troubleshooting/#sam-could-not-save-a-complete-snapshot) explains each case.
- **Recovery.** SAM is rebuilding the session's runtime and restoring its saved state. Wait for it to finish instead of resending.
- **Wake failed.** SAM could not safely wake the sleeping session or the queued wake prompt expired before delivery. The session is marked **Wake failed** in the list and a system message in the chat explains the reason, so the failure is visible instead of hidden in retry state. [Wake failed](/docs/guides/session-troubleshooting/#wake-failed) lists the reasons and what to do about each.
- **Failed tasks.** When a task fails while its workspace is still running, SAM snapshots the workspace and puts the conversation to sleep instead of deleting it. That covers a question the agent sent with its `request_human_input` tool that nobody answered, an agent that went quiet after a SAM check-in, and, in the **SAM** provider mode or on the installation's platform credential, a usage limit. (On your own subscription or key, or a project credential, SAM [waits out](/docs/guides/session-troubleshooting/#waiting-for-a-provider-limit-reset) a Claude Code or Codex plan limit, or a rate limit that says when it resets, instead of failing the task; other limits fail it as in **SAM** mode.) If the agent is still working when the task fails, SAM waits for its turn to end first (up to 8 hours by default). The failure banner stays, and sending a message wakes the same chat with its files restored. If SAM could not save the workspace, or the snapshot is incomplete, the chat says so. If SAM cannot safely snapshot the failed runtime, uncommitted changes may be lost; the chat explains what could not be saved. The saved workspace is kept as long as any sleeping chat's (seven days by default). [When a task fails](/docs/guides/session-troubleshooting/#when-a-task-fails) shows how to tell which happened.
- **Agent restarting.** The SAM agent on the chat's VM restarted (an operator restarted it, or it crashed), so the chat's agent is starting again on the same workspace, with its files and conversation. The chat shows **Agent restarting. Messages will wait.**; a message you send meanwhile is delivered when the agent is back. If the restart cut off a turn of a chat with an open task, SAM asks the agent once to continue where it was and says so in the chat; your message is not sent again. A chat with no open task gets a line saying the turn was cut off, and you send a message to carry on. A chat that comes back in a different checkout, because its worktree was removed, is not continued either. If restarts keep cutting the work off (three times within an hour, by default), SAM stops continuing by itself and says why. If the agent cannot be started again, the chat says so, and your next message tries again. This applies to VMs SAM rents. On your own machine the chat reopens its conversation after a restart, as before, without the capsule, and SAM does not continue a cut-off turn, start a chat with no conversation afresh, or start a given-up chat with your next message. See [Chats after an agent restart](/docs/reference/vm-agent/#chats-after-an-agent-restart).

You may also see a banner telling you a message was saved but its delivery was interrupted. **That one needs a decision from you** — SAM will not replay the message automatically, because replaying a prompt that already half-ran duplicates commits and pull requests. See [Your prompt may or may not have run](/docs/guides/session-troubleshooting/#your-prompt-may-or-may-not-have-run).

## Starting a New Chat

When you open a new chat with two or more agent profiles you haven't hidden, SAM asks **Who should take this?** and shows your recent profiles as cards; the one you used last is already selected. See [Choosing a profile for a new chat](/docs/guides/agents/#choosing-a-profile-for-a-new-chat). Otherwise SAM offers a few repo-aware **starter prompts** instead (for example, "What's in this repo?" or "Run the tests and fix any failures") so you can get moving without a blank page. Pick one or type your own.

Each profile's icon has a ring showing how much of its account's usage is left, and a profile whose account is used up says when it is back, so you can pick one with room. To change the model, effort, skill or machine size for just this chat without editing the profile, use **Chat options**, the sliders button at the end of the **To** row. See [Choosing a profile for a new chat](/docs/guides/agents/#choosing-a-profile-for-a-new-chat).

When you have more than one account for the chat's agent, the **To** row also says which one it will run on, for example **on Work Max**. Select it to run this one chat on another of your accounts, without editing the profile. See [Using another account for one chat](/docs/guides/agents/#using-another-account-for-one-chat).

To send on a desktop keyboard, press **Cmd+Enter** on Mac or **Ctrl+Enter** on Windows/Linux — plain **Enter** inserts a new line so you can write multi-line prompts. The composer shows the correct shortcut for your platform as a hint. On mobile, tap the send button; **Enter** always inserts a new line.

## Switching Between Chats

The session list groups chats by state, in this order:

1. **Needs attention** — a chat waiting for your answer (**Needs input**) or one SAM could not wake
   (**Wake failed**), including sleeping ones, raised in the last 24 hours. An older one moves to its
   usual section (Awake or Sleeping) and keeps its **Needs input** or **Wake failed** label.
2. **Awake** — chats whose agent is working or idle. An awake chat stays here however long it has
   been quiet; the list never hides one because of its age.
3. **Sleeping** — chats a message can wake. You can fold this section.
4. **History** — stopped, archived, completed, failed and expired chats. Folded until you open it.

Empty sections are not shown. Each heading shows how many chats it holds. On a phone, the list icon
at the right of the project-name bar carries an amber count of chats that need attention, so you can
see them without opening the list. Searching opens every section.

Within a section, the chat with the most recent message comes first. Only a new message moves a chat
up — from you, the agent, or SAM itself, such as a wake-failure notice. A chat moves between
sections when its state changes (for example, when it falls asleep or is archived), but sleeping,
waking, stopping, or archiving never makes it newer, so an old chat you archive doesn't jump to the
top of History. A chat with no messages yet is placed by when it was created.

The list loads the 100 chats with the most recent messages, plus up to 100 awake and up to 100
sleeping chats that are older than those. Older chats that need attention are counted separately
from that limit, so newer quiet chats cannot push them out of the list.

A chat you opened in the last 24 hours opens at once from a cache in your browser, then refreshes in the background. A thin bar at the top of the page shows while the refresh runs, and messages that arrived while you were away appear when it finishes. A chat that is not cached shows a loading indicator until its newest messages arrive. The previous chat never stays on screen while the next one loads.

Each chat opens on its newest messages. Scroll to the top, or select **Load earlier messages**, to load older history. Jumping to a timeline entry or a comment loads the history it needs first.

An unsent message in the composer stays with its chat when you switch to another chat in the project and back. Drafts are kept in memory only, never on disk, so a page reload discards them. The transcript cache belongs to your account and is deleted when you sign out. In a browser tab it is only read after the sign-in check completes. [The installed app](#reopening-a-chat-in-the-installed-app) reads it first. Its lifetime and size are configurable; see [query cache persistence](/docs/reference/configuration/#query-cache-persistence).

### Reopening a chat in the installed app

When SAM is installed on your device, reopening it on a chat you opened in the last 24 hours shows the copy saved on the device before SAM has checked that you are still signed in. Until that check answers, you can read and scroll the chat, but the message box and every button that sends or changes something are off, pictures and diagrams are missing, and SAM sends nothing except the check itself. Links still work. If SAM can't be reached, a notice says so and the chat stays readable.

If the check finds that you were signed out, that your access was withdrawn, that your second sign-in step is still open, or that somebody else is signed in, the saved copy is deleted and the usual page appears. Until then, and for as long as the device is offline (up to 24 hours after the last successful check), anyone who can open the installed app on that device can read the chats saved on it. To remove them, sign out while the device is online. Browser tabs don't do this: they show a chat only after the check.

## Session Filters (Shared Projects)

In a project shared with teammates, everyone's chat sessions appear in the same session list. A filter under the session search switches between **Mine**, the chats you started, and **All**, everything happening in the project; each choice shows how many chats it holds. Rows a teammate started carry a thin line in that person's colour on their left edge, with their name under the title. A chat a teammate [shared with you](/docs/guides/collaboration/#share-a-chat) isn't yours, so it's only under **All**; its notification also opens it.

For the full team workflow — inviting people, approving access, roles, and shared resources — see [Collaboration & Shared Projects](/docs/guides/collaboration/). To comment on a teammate's chat, mention someone, or drive a chat together, see [Work together in a chat](/docs/guides/collaboration/#work-together-in-a-chat).

## Focus Mode

On desktop, project chat has three layouts. Pick one with **Default / Focus / Zen** at the bottom
of the sidebar, or press **F** to cycle through them:

- **Default**: full navigation and the session list.
- **Focus**: the navigation narrows to a strip of icons (hover one for its name), so the
  conversation gets more room. The layout control becomes a single button that switches to the next
  layout.
- **Zen**: both sidebars disappear, leaving only the conversation.

In Zen, a thin glowing strip runs down the left edge of the window. Point at its top half (or tab to
it) and the navigation slides out; the bottom half does the same for the session list, so you can
switch chats without leaving Zen. Move the pointer away or press **Escape** to hide it again. To
leave Zen, choose **Default** in the navigation that slides out, click the strip, or press **F**.

On a phone, use [Showing only the conversation](#showing-only-the-conversation-on-a-phone) instead.

## Command Palette

The command palette finds a page, project, chat or node by typing part of its name. Open it with
**Cmd+K** (Mac) or **Ctrl+K** (Windows/Linux), with **Search...** at the top of the sidebar, or on a
phone with **Search...** in the menu (the ☰ button in the app bar).

Results are grouped as **Context** (things in the project you are in), **Navigation** (pages),
**Projects**, **Chats**, **Quick Actions**, **Nodes** and **Actions**. Use the arrow keys and
**Enter**, or tap a result.
