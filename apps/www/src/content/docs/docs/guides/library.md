---
title: Project Library
description: Keep reports, plans, images and prototypes in a project's Library, organize them in folders and tags, find them with search, and share them with your agents.
---

Every project has a **Library**: a place for files that belong to the project but not to its git
repository. Agents save their reports, plans, diagrams, screenshots and HTML prototypes there, and
you can upload your own files for agents to read. Library files stay after the workspace that
made them is gone.

Open it from **Library** in the project's navigation. The repository itself is under **Files**
instead; see [Project Files](/docs/guides/project-files/).

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/library-browse-mobile.png 2x" />
  <img
    src="/images/docs/library-browse.png"
    alt="The Library of a project called Payments API, with filter, new-folder and upload buttons and a search box at the top. It reads 4 files, 3 folders: folder cards release_notes with 2 files, runbooks with 1 file and research with 1 file, then a list of files led by ledger-migration-plan.md and checkout_flow_prototype.html, both marked Agent. Each file shows its size and age; on wider screens its tags, such as architecture and ledger, appear on the right."
  />
</picture>

## Browse and organize

- **Folders.** Select a folder card to open it; the path above the list takes you back up. Select
  the new-folder button, type a name and confirm to open a new, empty folder. A folder exists only
  while it holds files, so upload something into it: if you leave it empty, it is gone when you
  navigate away. A project can have as many folders as it needs, nested up to 10 deep (before
  16 December 2026 it was limited to 500 folders). Folder names are case-sensitive: `Docs` and
  `docs` are two folders.
- **List or grid.** The buttons at the top right switch between a list and a grid of cards (on a
  phone the Library shows the list).
- **Sort** by **Newest**, **Name** or **Size** (on a phone, under the filter button).
- **Filter** with the filter button: by tag, or by who added the file (**User** or **Agent**).
  Files an agent added carry an **Agent** label.
- **Tags.** Choose **Edit Tags** from a file's **⋮** menu. A file can have up to 20 tags of up to
  50 characters each, in lowercase letters, digits and hyphens.
- **Download** or **Delete** a file from its **⋮** menu. Delete asks first and cannot be undone.
- **There's no rename or move on this page.** To rename or move a file, download it, upload it
  where you want it under the new name, then delete the old one.

## Search

Type in the search box to find files in every folder, not only the one you are in (in a Library
of fewer than 300 files; see below). Search matches
part of a name, so `payout_` finds `payout_report_2026-12.md` and `payout_retry_runbook.md`
wherever they are. Folders are hidden while you search, and the count above the results says how
many matched. Neither the results nor the preview show which folder a file is in.

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/library-search-mobile.png 2x" />
  <img
    src="/images/docs/library-search.png"
    alt="The Library with payout_ typed in the search box. It reads 3 results for payout_ and lists payout_retry_runbook.md and two payout_report files marked Agent. The top-level files that do not match are gone from the list."
  />
</picture>

How search and browsing behave depends on the size of the Library:

- **Fewer than 300 files** (the usual case): the page searches every file's name, tags, folder and
  description, and ranks exact and starting matches first. Results update as you type.
- **300 files or more**: the page asks SAM instead, which matches part of the file name only. It
  searches the folder you are in and its subfolders, so go to the top level to search everything.
  Each folder view and each search shows at most 50 files, in the current sort order, with no way
  to load more: narrow it down with a folder, a tag or a longer search.

Agents don't search by name: they list a folder, with or without its subfolders, and filter by tag
or type (see [below](#your-agents-and-the-library)).

Before 16 December 2026 (release v2026.12.16.2), a search containing `_` found nothing in a
Library of 300 files or more, listing a folder whose name contains `_` together with its subfolders
(as agents do) returned nothing, and folders inside such a folder did not show. All three work
now.

## Preview a file

Select a file to preview it over the page. **Open in Library** in a preview opened from elsewhere
(a chat, the Inbox, an idea) takes you to the file here.

| File type                                         | Preview                                                                                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Images and video                                  | Shown in place                                                                                                                                         |
| Audio (MP3, M4A, AAC, WAV, OGG, Opus, WebA, FLAC) | Plays in the browser's audio player                                                                                                                    |
| PDF                                               | Shown in the page's PDF viewer                                                                                                                         |
| Markdown                                          | Rendered, including [Mermaid diagrams](/docs/guides/chat-features/#diagrams), with a **Source** view                                                   |
| HTML (for example, a prototype)                   | Runs as an interactive page in an isolated preview that cannot reach the network, with a **Source** view; see [Security](/docs/architecture/security/) |
| Anything else                                     | No preview: **Download** it to open it                                                                                                                 |

From the preview you can also **Download** the file, open **Comments** (select words in a
Markdown file to comment on that passage; see [Collaboration](/docs/guides/collaboration/)), and,
for a file an agent added or read, expand the line under its name to see **where it came from**:
the chats and ideas that uploaded, replaced or read it.

## Upload files

Select the upload button (**Upload** on a wider screen), then drop files onto the box that appears,
or select the box to pick them. They go into the folder you are in.

- A file can be up to 50 MiB. A project holds up to 10,000 files and 10 GiB in total.
- A name must start with a letter or digit and use only letters, digits, spaces, `.`, `_` and
  `-`, up to 255 characters. Rename a file such as `report (1).pdf` before uploading it.
- If the folder already has a file with the same name, that file is skipped, with no message.
  Upload it under another name, or delete the old file first.

Self-hosters can lower the per-file limit; see
[Browser Library upload limits](/docs/reference/configuration/#browser-library-upload-limits).

For a file only one conversation needs, it's simpler to
[attach it to your message](/docs/guides/chat-features/#attach-files-to-a-message). Use the Library
for files that should outlast the chat or be shared across chats.

## Your agents and the Library

Agents in the project's workspaces use the Library through their SAM tools:

- `upload_to_library` saves a new file, into a folder and with tags if the agent chooses, and
  `replace_library_file` writes a new version of one.
- `list_library_files` and `download_library_file` let an agent find and read a file you
  uploaded. It lists by folder, tag or file type, not by name, so to hand an agent a file, upload
  it and tell it the file's name and folder.
- `display_from_library` shows an existing file in the chat.
- `update_library_file` moves or renames a file, changes or clears its description, and adds or
  removes tags.
- `delete_library_file` deletes one file, and `delete_library_files` deletes many: a list of files,
  or everything in a folder, optionally only files older than a date or uploaded by agents. A dry
  run first lists exactly what would go, with the total size. One call deletes at most 500 files
  (a superadmin can change this with `library.mcpBulkDeleteMaxFiles` in **Admin → Settings**) and
  says how many matching files remain. Deleting frees the space at once.

Deleting cannot be undone. Agents can update and delete Library files only when the person running
them can edit the project (an owner or admin), the same rule as the Library page. Every delete and
update is logged with the file, its folder and size, and the task and chat that made it.

When an agent adds, replaces or shows a file, the chat shows it as a document card you can open.
The card keeps working after the workspace is gone; see
[Document cards](/docs/guides/chat-features/#document-cards). The chat's **Related** list and the
idea it worked on link the file too; see [Related work](/docs/guides/chat-features/#related-work).
