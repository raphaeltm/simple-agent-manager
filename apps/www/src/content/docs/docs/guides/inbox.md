---
title: Inbox
description: One place for everything your agents need from you — questions, permissions, secrets, approvals, reviews, results and tasks — across every project, on a phone or a desktop.
---

The Inbox lists everything waiting on you: an agent's question, permission request, secret,
Operations approval, review, result or task for a person, and the **Problems** SAM files itself when
something of yours fails. You answer from the Inbox instead of opening each chat. It replaced the
notification bell panel and the project **Notifications** page.

## Open the Inbox

- **Across every project**: **Inbox** in the main navigation, or the inbox icon at the top of the
  navigation (on a desktop) or in the app bar (on a phone). Its number counts the items you can act
  on in every project.
- **For one project**: **Inbox** in the project's navigation, under **Chat**. Its number counts
  that project only. The project's [Overview](/docs/guides/project-overview/), where a project
  opens, shows the first items under **Needs you**; opening one there and going **Back** returns
  you to the Overview.

On a desktop the inbox icon opens a quick view of the first items. Where one tap is safe it offers
the answer right there: **Allow** / **Deny** for a permission (never "always allow"), the options of
a question with three or fewer short options, **Looks good** for a review and **Got it** for a
result. Anything else opens
the item on the Inbox page; **Open inbox** opens the page. On a phone the icon opens the page.

![The Inbox quick view on a desktop: a permission with Allow once and Deny buttons, an approval, a question stack, a task, a review with a Looks good button and a Problem, and an Open inbox button at the bottom.](/images/docs/inbox-quick-view.png)

## The list

![The Inbox on a desktop: the Inbox title, the ? button and the filter chips on one row. On the left, the search box, the Project, Type, Agent, Age and Group filters, "9 items" with Select all 9, and the list. On the right, the open permission request: Permission · Expires in 4m · 13m ago, its command, link chips, a collapsed Context line and the Allow once, Deny and Always allow in this chat buttons. The reply box at the bottom says Why decline? Tell the agent….](/images/docs/inbox-desktop.png)

Each row is the ask in one sentence, then the project (in the cross-project Inbox), the chat, how
long ago, and what the agent is doing: **paused on this** in amber when it is stopped waiting for
you, or **still working**, **finished** or **never started**. A permission with a deadline shows the
time left instead. An item with Library files says how many beside a paperclip (**3 files**). A plus
sign (**3+ files**) means the item has more files, or more responses with links, than SAM reads for
it, so the number is a minimum. Several asks from one chat are stacked: the row says **3 from** the
chat.

The order is: items with a live deadline first, then the ones an agent is stopped on, oldest first,
then the rest, oldest first.

The title and the filter chips share one row at the top; **?** beside the title opens a
short note on what the Inbox holds. The chips filter the list: **Needs you** (everything you can act
on), **Blocking** (agents stopped on you), **Tasks**, **Reviews**, **Updates** and **Archived**.
**Archived** is pinned at the end of the row, so it is on screen without scrolling the chips; on
phones and tablets it shows as an archive-box icon. Results have no chip of their own: they are under **Needs you**. **Updates** holds the notifications
that are not asks: finished tasks, pull requests, mentions, comments, shared chats and failures.
Selecting one marks it read and opens it.

**Archived** works like an email archive: what you archived, answered or replied to most recently
is at the top, and each row says when (**Archived 2h ago**, **Answered 4m ago**, **Replied just
now**). It holds the questions, reviews and results you archived or answered, tasks you archived,
permissions you declined by replying and then archived, and the items still with the agent after
your reply. One chat's items stay together, placed by the newest of
them. Open an item there to check on it after the agent has had time to act on your reply.

Tasks marked done, problems closed by **Retry** or **Resume** (or that recovered on their own),
pending permission requests you archived, and secret or approval requests you decided are not
listed under **Archived** yet.

Under the chips (except in **Updates**), the Inbox page has a search box and filters for narrowing
the list and clearing many items at once ([Clear many at once](#clear-many-at-once)).

## Clear many at once

When the Inbox fills up with results you have read, old problems and asks that no longer matter,
clear them in one go instead of archiving one by one. Selecting works under **Needs you**,
**Blocking**, **Tasks** and **Reviews**. **Updates** has no selection: dismiss each update on its
own. **Archived** can be searched and filtered but not selected.

1. **Start with a Quick cleanup** if one fits: under **Needs you**, with no search or filter on,
   cards above the list offer common clutter in one tap. Otherwise, **narrow the list** with the
   search box and filters, then **select** what to clear.
2. **Archive.** On a desktop, the summary beside the list shows what archiving will do; choose
   **Archive N** there. On a phone, **Archive N** in the bottom bar goes straight through unless
   something in the selection needs a look first (an agent paused on it, a permission, secret or
   approval request, or a team task someone else took); then the summary opens first. Either way
   you have a few seconds to **Undo**.

![The Inbox on a desktop with all 17 items selected: every row has a ticked checkbox and Select all has become Select none. On the right, "17 selected" with a breakdown by project and by type, an amber note "2 agents are paused waiting on these. Archiving doesn't tell them: they stay paused until you write in the chat or the request times out.", an unticked "Also archive 3 permission, secret or approval requests" checkbox, and an Archive 14 button with "You can undo for a few seconds." under it.](/images/docs/inbox-batch-selected.png)

### Quick cleanups

Each card selects its items; check them in the list, then archive. A card is offered only when it
would pick up at least three items.

- **Results from finished agents**: nothing is waiting on these.
- **Problems older than 3 days**: if one still matters, retry it from its chat.
- **Anything older than a week** that no agent is paused on.

The cards show only under **Needs you** and disappear while a search or filter is on.

### Narrow the list

- **Search** matches item titles and chat names (and project names in the cross-project Inbox).
- **Project** (cross-project Inbox only), **Type** (Questions, Reviews, Results, Tasks, Problems,
  Permissions & secrets, Approvals), **Agent** (paused on it, still working, finished, or no agent
  running) and **Age** (older than a day, 3 days or a week). Each option shows how many items it
  would leave.
- **Group** sorts the list under headers by project, type or chat. A group header can select the
  whole group, collapse it, or **Archive all** of it. **Archive all** follows the same rule as
  **Archive**: it goes straight through, or selects the group and shows the summary when
  something in it needs a look.

The filters also decide which item **‹** and **›** step to when you open one. On a phone they are
behind the filters button (the sliders icon beside the search box); **Show N items** closes the
sheet, and the filters you have on show as pills you can remove.

![The Filters sheet on a phone, with Reset at the top: Project (Acme Billing 15, Infra 2), Type (Questions 2, Reviews 1, Results 9, Tasks 1, Problems 1, Permissions & secrets 2, Approvals 1), Agent (Agent paused on it 5, Agent finished 11, No agent running 1), the start of Age, and a Show 17 items button at the bottom.](/images/docs/inbox-batch-filters-mobile.png)

### Select

- **On a desktop**, click an item's icon: it turns into a checkbox. Shift-click selects a range.
  While anything is selected, clicking a row adds or removes it instead of opening it; **Clear**
  the selection to open items again. **Select all N** selects everything that matches.
- **On a phone**, tap **Select**: a tap on a row now selects it, and **Select all N** appears.
  **Done** clears the selection.
- A stacked row (**3 from** a chat) selects every item in its stack.

![The Inbox on a phone filtered to Results: a Results pill, "9 of 17 match", Select none and Done, every row ticked, and a bar pinned at the bottom with a close button, "9 selected" with "See what's in it" under it, and an Archive 9 button.](/images/docs/inbox-batch-selected-mobile.png)

### Archive what you picked

On a desktop the selection takes the place of the open item on the right. On a phone a bar at the
bottom shows the count and **Archive N**; **See what's in it** opens the summary. The summary
shows what you picked by type (and by project, in the cross-project Inbox), and what archiving
will do:

- **Archive tells no agent anything.** If agents are paused on the selection, a note says so:
  they stay paused until you write in their chat or the request times out.
- **Permission, secret and approval requests are left out** unless you tick **Also archive**.
  Left out, they expire on their own: permissions after 30 minutes in a task or 2 hours in a
  conversation, secret requests after 24 hours, Operations approvals after an hour. If you tick
  it, a secret request is declined and an approval denied, and a permission leaves your inbox but can
  still be answered in its chat. A permission you already declined by replying is not a request
  any more, and is archived with the rest.
- **A team task someone else took** is left alone.

Archiving many works like archiving one ([Archive](#archive)): one receipt with **Undo**, and
nothing is sent until the Undo window ends. **Undo** covers only your latest archive: starting
another one sends the previous one at once. If you leave the page first, the archives are sent
then.

### Limits

To make the filters cover every item, the Inbox page reads the whole list, up to 500 items. Past
that, the count says how many were loaded and **Load more** reads the rest. Under **Archived** the
list is read newest first, so what waits behind **Load more** is older history.

The 500-item limit (`VITE_INBOX_LIST_MAX_ITEMS`), the cleanup ages
(`VITE_INBOX_CLEANUP_PROBLEM_DAYS`, `VITE_INBOX_CLEANUP_OLD_DAYS`) and how many archives are sent at
once (`VITE_INBOX_ARCHIVE_CONCURRENCY`, 4) are set when the web app is built. The standard deploy
does not pass them, so changing them means building the web app yourself.

Implementation: `InboxBatchFilters` (`apps/web/src/components/inbox/InboxBatchFilters.tsx`), the
filter, cleanup and archive rules in `apps/web/src/components/inbox/inbox-batch-model.ts`, the
straight-through rule in `apps/web/src/pages/inbox/InboxPage.tsx`, and `usePendingArchive`
(`apps/web/src/components/inbox/usePendingArchive.ts`).

## Answer an item

On a phone, select a row to open the item full screen; **‹** and **›** step to the previous and next
item. On a desktop the open item sits beside the list.

The item reads as a conversation with the agent. Its first message is the ask: the kind, the
agent's state and how long ago it was filed (on a desktop, point at it for the exact date and
time), the ask, the agent's reason, links to the ideas, files or pull requests it
mentioned, and **Context** (the messages before the ask and what the agent has done since). Open
Context and those messages look as they do in the chat: the agent's replies formatted, your own
messages as your bubbles with the files you sent as cards, and what SAM wrote to the agent as a
notice or folded under **Show system context** (`InboxContextMessages`,
`apps/web/src/components/inbox/InboxContextMessages.tsx`). A message too long to show whole is
cut, with a link to read it in the chat; copying a message or having it read aloud is done in
the chat. A picture a message names by address stays a link there, so opening Context asks no
other site for anything (`images="link"`). **Hide context** at the end folds it again. The
answer controls sit inside that message. Your replies, the agent's responses and a note for each
edit the agent made to the item follow in time order, and once the agent responds or edits the
item the controls move to that latest entry, so there is only one set. **Show more of the
conversation** reads earlier replies, later responses and older edits. The chat composer is pinned
at the bottom ([Reply to an item](#reply-to-an-item)).

A Library file on the ask, on a response or on an edit is shown in place
(`LibraryFileCard`, `apps/web/src/components/library/LibraryFileCard.tsx`):

- A **picture** shows as the picture. A **video** shows as a frame with a play mark and its
  length. Two or more that follow one another share a two-column grid (`InboxLinks`,
  `apps/web/src/components/inbox/InboxLinks.tsx`).
- Any other file shows as a card: the name the agent gave it, then the file's own name, type and
  size, for example **PDF · 17 pages · 2.4 MB**. A PDF's card carries its first page as a cover.

Select one to open the preview; a video plays there. Other links stay small chips. A file that
was deleted shows as **No longer in the library**, and one your access does not reach as
**Not available to you**.

In the preview, **‹** and **›** or the left and right arrow keys go through every file of the
conversation in the order it is on the page: the agent's files, pictures in the text and the files
you sent. The preview says where you are (**3 of 9**) and stops at the first and last file. The
item scrolls along underneath, so closing the preview leaves you at the file you got to, outlined
for a moment (`FileGalleryScope`, `apps/web/src/components/library/FileGalleryScope.tsx`;
`LibraryPreviewProvider` in the same folder). A comment you have not posted keeps you on its file
until you post or clear it. Files inside a folded **Context** and in **Files in this item** are not
part of this order, and a file linked in a sentence opens on its own.

Opening a file also reads the older part of a long conversation, up to ten pages
(`useInboxGalleryPages`, `apps/web/src/components/inbox/useInboxGalleryPages.ts`). While some of it
is still unread the count says so (**3 of 9+**); **Show more of the conversation** reads the rest.

A card's name, type and size are read straight away, but the file's contents are not read until
the card is near the screen, and at most three files are read at a time (`useStillRead`,
`apps/web/src/components/file-card/still-queue.ts`). A picture or PDF over 3 MB, or a video over
10 MB, is never read for its card: it shows as a card with its type icon, and opens in the preview
(`stillKindOf`, `apps/web/src/components/file-card/file-still.ts`). The request states that limit,
so a file replaced by a larger one since is refused before it is read (`cardReadUrl` in the same
file; `maxBytes` on the preview route, `apps/api/src/routes/library.ts`). A PDF's cover is drawn in
your browser from the file, and the code that draws it is loaded only when a PDF card is on
screen (`pdfCoverFor`, `apps/web/src/components/file-card/pdf-cover.ts`). The rows of **Files in
this item** read nothing but each file's name, type and size.

An agent can also place a Library picture or video inside the text of its ask or of a response,
by writing a markdown image whose target is `library:` followed by the file's id, or the file's
own link in the app. The file must be in the item's own project: a link to another project's file
stays a link (`libraryEmbedRef`, `apps/web/src/components/markdown/markdown-embed-ref.ts`). It shows between the paragraphs with its caption, and opens the same
preview; two or more alone in one paragraph share the grid (`MarkdownImage` and
`MarkdownParagraph`, `apps/web/src/components/markdown/MarkdownEmbeds.tsx`). Only Library files
are shown this way. Any other image in an inbox item's text stays a plain link and is never
loaded, so a picture in the text cannot make your browser call another site. Agents are told to embed only
what you need to see while reading, and to attach the files you should keep. A file placed in
the text is not counted by the paperclip unless the agent also attached it.

The paperclip in the item's top bar counts the item's Library files and opens **Files in this
item**: every file on the ask and in the agent's responses, newest first, each with where it is
and when it was added. It is a sheet on a phone and a panel at the right edge on a desktop, and
shows 30 files at a time with **Show more files** under them (`InboxFilesPanel`,
`apps/web/src/components/inbox/InboxFilesPanel.tsx`). Select a file to open its preview. The arrow
beside it shows the message the file came from and moves keyboard focus there. When that message
is not on the page yet, SAM reads further pages of the conversation for it, ten at most; past
that, or when a page cannot be read, it stops at **Show more of the conversation** and says so
(`useInboxEntryJump`, `apps/web/src/components/inbox/useInboxEntryJump.ts`). A file attached more
than once is listed once, where the agent last put it (`inboxItemFiles`,
`packages/operations/src/inbox-item-files.ts`). The list holds at most `inbox.itemFilesMax` files
(100 by default) from the item's newest `inbox.itemFilesMax` responses with links; past either,
the count gets a plus sign (for example **3+**) and the list says older files are in the
conversation (`listedItemFiles`, same file). Everyone who can see the item sees its files, each
opened with that person's own Library access. Someone who can see the item but cannot read its
chat has no arrow for a file from a response, and the arrow for a file an update added shows the
request (`fileEntryKey`, `apps/web/src/components/inbox/inbox-conversation-model.ts`).

Everyone who can read the item's chat sees the notes of the agent's edits. A note says what changed
(title, text, files and links added, links removed) and shows the agent's own line when it gave
one; it does not show the earlier wording.

When you open an item you already replied to, the view starts at the first thing the agent did
after your own last reply, not at the top. On a team item where only a teammate replied, it
starts after their last reply. It stays there while the files above it load, until you scroll
(`openingEntryKey`, `apps/web/src/components/inbox/inbox-conversation-model.ts`;
`holdOpeningTurn`, `apps/web/src/components/inbox/inbox-opening-scroll.ts`). A **New since your
reply** line sits above the first thing the agent did after your own last reply
(`newSinceReplyKey`, same model file). While a delivered reply is with the agent, the conversation
ends with **With the agent. It has not responded yet.**, or **It has not responded to the latest
reply yet.** when the agent responded before that reply. While delivery is pending it says
**Delivering your reply…**. A failed or overdue delivery says **Reply delivery not confirmed. Open
the chat to check before resending.** or **Reply not yet delivered. Open the chat to check.**, in
the warning colour (`threadStatusLine`, same model file).

The answer controls by kind:

| Kind               | Answer                                                                                                                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Question           | One of the agent's options. With more than five options they become a list with one **Send** button. A typed answer is a reply in the composer.                                                     |
| Permission         | The exact options the agent's tool offered, such as **Allow once**, **Always allow in this chat** or **Deny**. The command it wants to run is shown above them.                                     |
| Secret             | The secure value field; it is saved encrypted and never shown to the agent ([details](/docs/guides/secret-execution/#let-the-agent-ask-you-for-a-secret)). **Decline** says you will not supply it. |
| Approval           | **Approve** or **Deny** (superadmins, Operations project).                                                                                                                                          |
| Review             | **Looks good**. Anything more is a reply in the composer.                                                                                                                                           |
| Result             | **Got it** closes it without waking the agent. Anything more is a reply in the composer.                                                                                                            |
| Task               | Read-only in the Inbox for now: the task's title, why a person is needed, its steps and links. **Archive** closes it. See [Tasks for people](#tasks-for-people).                                    |
| Problem            | The fix for what failed, such as **Retry** or **Wake the chat**. See [Problems SAM files for you](#problems-sam-files-for-you).                                                                     |
| Form, Sign-in link | Answered in the chat: the item says **This request is answered in its chat.** with an **Answer in chat** button.                                                                                    |

After you answer, a one-line receipt confirms what was sent and the next item opens. Answering the
last item of a stack moves on to the next stack; answering the last item leaves an empty Inbox. If
the item was answered somewhere else meanwhile (in the chat card, another tab or by a teammate), it
closes by itself. If sending fails, the item stays open with the error.

![A question opened full screen on a phone: "1 of 3 from Ship billing", then "Question · Paused, waiting on this · 13m ago", the question, the agent's reason, link chips, a collapsed Context line, the Include VAT and Show VAT separately buttons, and the Reply to the agent… box pinned at the bottom.](/images/docs/inbox-item-mobile.png)

**Open chat** (the speech bubble at the top) opens the conversation the ask came from. An answer
given in the chat card is the same answer, so the Inbox catches up.

## What agents file

Agents file items with their `inbox_write` tool, and read what is already open with `inbox_read`
(`apps/api/src/routes/mcp/inbox-tools.ts`, over `packages/operations/src/inbox-agent-core.ts` and
`inbox-agent-edits.ts`).
Every session is told that nobody reads its chat: you see only what the agent puts in your inbox
(`apps/api/src/routes/mcp/instruction-inbox-guidance.ts`). So an agent files the answer or finished
work you asked for as a result, something to check as a review, and a decision it needs as an ask.
A question or an answer left only in the chat reaches nobody. Agents are also told to file only what
is worth your time and to write each item like a short note to a colleague in clear, simple
language: a one-sentence title with the outcome or the ask, then brief, easy-to-read context in
markdown (short paragraphs, bullet lists, bold for what matters), without IDs or jargon. The Inbox
and the chat card show that context as formatted text; the push notification shows it plain. A routine run with nothing for you, or work another agent
handed out (which reports back to that agent), files nothing. SAM files nothing on an agent's
behalf; the only items SAM files itself are [Problems](#problems-sam-files-for-you).
The tools need a session started from a task or a project chat, as `request_human_input` always did;
a chat opened directly on a workspace has no inbox to file into.

- **Ask** (`ask`): one question with one way to answer it: options, free text, or Yes / No. A
  blocking ask means the agent is stopped until you answer: the chat shows **paused on this**, you
  get a push, and it expires on the question schedule in
  [Admin settings](/docs/guides/admin-settings/#inbox). A non-blocking ask lets the agent keep
  working and never expires. `request_human_input` files a blocking ask.
- **Review** (`review`): something the agent wants you to evaluate, such as a pull request or a
  preview. Answer **Looks good** or reply. It never expires.
- **Result** (`result`): what you asked for, such as the answer to a question, a finding, or work
  that is done. The title is the outcome and the details follow. **Got it** closes it and leaves
  the agent alone; a reply wakes the agent's chat with your reply. The reply endpoint follows the same access and wake rules as sending a message in its chat, including a sleeping agent. It never blocks the agent and
  never expires. You get a push titled **Result ready** that opens the item.
- **Task** (`assign`): work only a person can do, such as adding a production secret or deciding a
  price. It never blocks the agent and never expires; a soft due date only sorts and highlights it.
  See [Tasks for people](#tasks-for-people).
- The agent may edit the wording or links of its own open item (`update`), or withdraw it when it
  is no longer needed (`cancel`, with a reason). Every edit leaves a note in the item's
  conversation, written by SAM from what changed: the title, the text, links added and removed,
  plus a short `note` from the agent when it gave one (`updateAgentAsk`,
  `packages/operations/src/inbox-agent-edits.ts`). The note is stored in the same write as the
  edit, so an edit never happens without one. A withdrawn item leaves your inbox and the agent is
  not told anything new.

Each item carries a one-sentence title, the agent's context (markdown), and links to ideas, Library files,
policies, knowledge, other chats, pull requests of the project's repository, or previews of its
workspaces. Each link is checked to belong to the project when the item is filed, and opens with
your own access. A Library file opens in a preview over the Inbox rather than on the Library page:
close it (the x, Escape, or Back on a phone) and you are back on the item, with anything you had
typed still there. **Open in Library** in the preview's header goes to the file in the Library.
Library links in chat messages, idea pages, the Comments page and workflow outputs open the same way.

Related items from one chat share a group and stack together. When an agent files
an item that looks like one already open (same group, or a title with most words in common), it is
shown the open one so it can point you there instead of filing a duplicate.

An item you answer in the chat card or in the Inbox is the same record: answering either closes
both, and the agent is woken in its chat with your answer. **Got it** on a result is the exception:
there is nothing for the agent to do, so its chat is not woken (`answerAsk`,
`packages/operations/src/inbox-write-core.ts`).

## Reply to an item

Every item with a chat behind it has the project chat's own composer at the bottom: type, attach
files, dictate, or paste. **Send** puts your message in the agent's chat with a pointer to the
item, and a receipt says **Sent to the agent’s chat. This comes back if it responds.** The item
then leaves Needs you. In the agent's chat your message carries a small **Re:** chip naming the
item; select it to open the item. On a pending permission the composer says
**Sending declines this request** before you send: your message goes to the agent as the reason.
A permission you declined this way keeps its conversation, without the permission buttons, and you
can still reply to it. **Archive** closes it whenever you are done, whether or not the agent has
responded; after that the agent can no longer respond on it.

In the list, an item that came back shows a green dot and **The agent responded**, with who
replied. Items still with the agent are listed under **Archived** with a **With the agent** label.
While delivery is pending they say **Delivering your reply…**. Failed deliveries return to Needs
you as **Reply delivery not confirmed**; replies still pending after `inbox.replyDeliveryWaitMinutes`
(two minutes by default, configurable in Admin → Settings) return as **Reply not yet delivered**.
Open the chat to check before resending. A delivery outcome never acknowledges your message.

## Replies and the agent’s response

A reply sends your message and attachments to the item’s source chat. The agent receives the item
reference and decides whether your message answers the ask, needs a response, or changes the ask.
Your chat transcript keeps your original message; the item guidance is delivered only to the agent.
Text replies join a running turn through live steering when supported, including after a workspace
is recreated. An idle or unsupported agent gets the next prompt instead. Attachments and replies
that exceed the live steering size limit use that next-prompt path.

Your reply shows on the item as you wrote it, with Markdown rendered (bold, lists, links) and the
line breaks you typed. Files you sent with it show under it as thumbnails and cards, as they do
[in the chat](/docs/guides/chat-features/#attach-files-to-a-message)
(`ReplyTurn` in `apps/web/src/components/inbox/InboxConversationTurns.tsx`), and open in the same
preview as the agent's files (`SentFilePreview`,
`apps/web/src/components/sent-attachments/SentFilePreview.tsx`).
**Files in this item** and the paperclip count stay the agent's files only.

While your reply is **with the agent**, the open item leaves Needs you and Blocking and appears in
Archived with who replied. A team item leaves everyone’s inbox. This does not close the ask,
decline a secret request, or approve an Operations action. Replying to a pending permission does
**decline that permission first**, so the agent can read your message. Once you archive a permission
declined this way, the agent's `inbox_read` method `get` and `inbox_write` method `respond` on it
return not found.

An agent uses `inbox_write` method `respond` with `ref` and `body` to respond on that item, or
`update` to change its ask. A response can carry `links`, in the same shape and with the same
checks as when filing: to hand you a file, the agent uploads it to the Library and attaches it to
the response as a `file` link, and it shows under the response: a picture or video as a picture,
any other file as a card
(`respondToAgentInboxItem`, `packages/operations/src/inbox-agent-replies.ts`). A link that is not
the project's is refused before the response is stored. Sending the same words again with the
same links, in answer to the same reply (the same `replyMessageId`), is the same response: a
retry adds nothing. The same words with other files, or in answer to another reply, is a new
response. A response sent with links is shown only once its links are stored, so nobody reads
the words without the files (`withConversationEntries`,
`packages/operations/src/inbox-conversation-entries.ts`); if the agent is told the response
failed, repeating it unchanged completes it. An item's conversation comes with the agent's
most recent edits, up to `inbox.conversationUpdatesMax` (100 by default); older ones are read a
page at a time with **Show more of the conversation**. The agent passes `replyMessageId` from the received SAM header, so
any other queued reply stays with the agent until it handles that reply too. With no outstanding
replies, ordinary responses and updates need no message id. Method `resolve` treats the observed reply
as the answer to a question, review or result and keeps it out of your inbox. It requires that
message id and refuses while another reply is outstanding. It cannot resolve
secrets, Operations approvals or tasks assigned to people. If the agent carries on without acting
on the reply, the item stays with the agent, including after its task finishes. It should never
file a duplicate item for the same conversation. An agent must handle outstanding replies before
withdrawing the item with `cancel`. A response on a system error linked to the source chat
brings it back without closing the error.

A failed or expired delivery does not bring the item back. Sending the reply again explicitly
creates a new delivery; expiry does not prove the earlier message was never received. If acceptance
was interrupted before a canonical message exists, an explicit retry resumes the same delivery id.
Concurrent attempts are deduplicated, and a conflicting receipt is rejected. If delivery remains
ambiguous, inspect the source chat before sending again.

The composer posts to `POST /api/projects/:projectId/inbox/items/:ref/reply`
(`InboxReplyComposer`, `apps/web/src/components/inbox/InboxReplyComposer.tsx`).

## Tasks for people

Only an agent can assign a task today. To hand work to a teammate, ask the agent in its chat, for
example _"assign adding the Stripe production key to Ana"_, or _"give the pricing decision to the
team"_. The teammate gets a **Task** row in their Inbox and a push.

### If you were given a task

The task opens in your Inbox like any item: its title, why a person is needed, its steps and links,
and the chat it came from. In the app today a task is read-only, so finishing it takes a message:

1. Do the work.
2. Tell the agent it's done. If you can write in the chat the task came from (you started it, or it
   was [shared with you](/docs/guides/collaboration/#share-a-chat)), select **Open chat** (the
   speech bubble at the top) and say so, for example _"done, the key is in the production
   environment"_. Otherwise tell the person who started that chat, or comment on the task through
   the [API](/docs/reference/api/#inbox): a comment from the assignee wakes the agent.
3. Leave the task open until the agent has picked it up. **Archive** it once the agent knows, or
   if you won't do it. Archiving tells the agent nothing, so if it should stop waiting, say so in
   the chat or comment on the task first.

Controls for ticking steps, commenting, marking it **done**, handing it on and **I'll take it** come
with the task view in the next release; until then they are available through the
[API](/docs/reference/api/#inbox).

### How tasks work

An agent assigns a task to one project member or to the team, with a one-sentence title, why a
person is needed, optional steps and links. The member must be an active member of the project;
anyone else is refused when the task is assigned and when it is handed on. The agent keeps working,
and its chat watches the task. A team task is listed for every member until one of you takes it:
from then on it is theirs, and it no longer counts as waiting on the others. Members whose role
cannot write tasks (viewers) can read a task and comment on it, nothing more.

The agent that assigned the task is woken in its chat when you comment, take it, hand it on, mark it
done or reopen it. Archiving it wakes no one. Ticking steps is recorded and does not wake it unless it asked for
that. A comment wakes it only when it comes from the assignee, the member who took the task, or
someone who can write in the agent's chat; anyone else's comment is kept, and the agent reads it the
next time it wakes.
A comment from someone other than the chat's owner reaches the agent as a teammate's input, not as
an instruction from the owner. Another chat of the same person can watch the task instead of
assigning a duplicate (`attach`); it is woken when the task is taken, handed on, finished or
reopened, and reads the comments at those wakes.

A teammate who cannot read the agent's chat still sees the task, its steps, links and discussion,
never the chat transcript. Task discussion also appears on the project's Comments page for the
people who can read the task; for everyone else it neither takes a place on the page nor counts in
its total (`listProjectCommentInbox`, `packages/project-data/src/do/project-comment-inbox.ts`).
If you leave the project, your open tasks go to the team and the agent is told. If the agent's chat is archived or its work has finished, the task stays open for you; the
changes are recorded but no longer wake that chat.

Implementation: `assignAgentTask` (`packages/operations/src/inbox-agent-tasks.ts`), the task
operations in `packages/operations/src/inbox-task-core.ts`, and comment wakes in
`decideInboxTaskCommentWake` (`apps/api/src/services/agent-wake-authorization.ts`).

Limits are in [Admin settings](/docs/guides/admin-settings/#inbox): open tasks per chat
(`inbox.openTasksPerChat`), steps per task (`inbox.taskStepsMax`), chats watching one task
(`inbox.watchersPerItemMax`), activity rows shown (`inbox.taskActivityMax`), and how long a finished
task still wakes its watching chats, so a reopen reaches them (`inbox.closedTaskWatchHours`).

## Problems SAM files for you

When something of yours fails, SAM files a **Problem** item for you itself, with the fix as its
button (`packages/operations/src/inbox-error-core.ts`, `apps/api/src/services/inbox/system-errors.ts`):

| What failed                                                        | Example title                                                   | Buttons                                     |
| ------------------------------------------------------------------ | --------------------------------------------------------------- | ------------------------------------------- |
| A task failed to start or stopped before finishing                 | **"Fix login" couldn't start**                                  | **Retry** (when available), **Open chat**   |
| A chat couldn't wake                                               | **Couldn't wake "Ship billing"**                                | **Wake the chat** (VM chats), **Open chat** |
| A chat went to sleep without a fresh snapshot, so work may be lost | **"Ship billing" went to sleep without saving its latest work** | **Open chat**                               |
| An automation keeps failing, or SAM paused it                      | **Automation "Nightly deps" was paused after 3 failed runs**    | **Resume** when paused, otherwise none      |
| Your answer to an agent was never confirmed delivered              | **Your answer didn't reach the agent in "Ship billing"**        | **Open chat**                               |

![A Problem open in the Inbox on a desktop. The list on the left, under the search box and filters, ends with "“Fix rounding in tax totals” couldn't start", never started. The open item reads "Problem · Never started · 13m ago", the same title, "The workspace or VM did not finish starting up.", a collapsed Context line, and Retry and Open chat buttons under it.](/images/docs/inbox-problem.png)

**Retry** starts the task again from its original request right away, in a new chat and workspace; it does
not continue the failed chat. To keep the work the chat already did, use **Open chat** and reply
there (see [When a task fails](/docs/guides/session-troubleshooting/#when-a-task-fails)). **Retry**
is offered only when the failure can be retried and you own the project, and **Wake the chat** only
for VM chats: an Instant chat wakes when you reply in it.

A task you stop yourself, or one that ends normally, files nothing. A failed task gets its item
within about five minutes. If the same thing fails again, the open item is updated instead of a
new one filed. When it recovers (the task is retried, the chat wakes, the automation runs), the
item closes by itself. An item you archived stays archived while the thing keeps failing.

## Archive

**Archive** (the box at the top) means you will not act on the item: it leaves your inbox, and no
agent is told. The agent stays where it is until you answer something or write in its chat.
Archiving a question also keeps SAM's automatic check-ins off that chat until you write in it (for
up to `inbox.archiveCheckinHoldHours`, a week by default), so nothing nudges the agent.

- A question, review, result or task closes.
- A secret request closes as declined and an approval as denied, without telling the agent.
- A permission request leaves your inbox but is not answered: it stays pending in its chat, where
  you can still answer it, and the agent keeps waiting until it gives up on it.
- A permission you already declined by replying closes, and is listed under **Archived**. You can
  no longer reply to it and the agent can no longer respond on it; write in the chat instead.
- A Problem has no agent to tell.

For a few seconds the
receipt offers **Undo**; nothing is sent until that time is up. If you leave the page or close the
tab first, the archive is sent then. The same holds for a batch ([Clear many at once](#clear-many-at-once)).

## How it stays up to date

The Inbox reads the record each ask lives in; it keeps no copy. It refreshes when you open it, when
you come back to the tab, and when a new notification arrives over the app's live connection.
[Web Push](/docs/guides/notifications/#delivery-channels) and notification preferences work as
before.

If a permission decision changes before the queued reply can decline it, that delivery fails
with an inspectable conflict. SAM does not retry the conflicting decision. The item returns to
Needs you as undelivered; inspect the chat before sending another reply.

Agent responses and updates return `withAgent`. It stays true only while outstanding replies are delivered or within the bounded pending window.
Even when false, undelivered replies still require explicit handling: `inbox_read` method `get` on the item returns the source chat’s canonical `conversation` and `pendingReplyIds` visible on that page. Follow `replyCursor` / `responseCursor` / `updateCursor` with the returned conversation cursors to read more, including earlier failed deliveries. Reading acknowledges nothing; handle each observed reply explicitly before resolving the ask. Other chats’ existing item reads do not expose the source conversation. Once a person archives a permission they declined by replying, `get` and `respond` on it return not found, so its outstanding replies need no further handling.

A response without `replyMessageId` names the pending IDs in its refusal and tells the agent how
to read them. It never acknowledges a reply implicitly.

Conversation pagination reads every stream initially. On continuation, supply only non-null returned cursors: `replyCursor` advances replies, `responseCursor` advances responses and `updateCursor` advances update notes towards older ones (`conversationStreams`, `packages/operations/src/inbox-conversation-entries.ts`). An omitted stream is skipped on that continuation, preventing already-exhausted replies, responses or notes from restarting. `hasMore` covers the streams requested in that call.
