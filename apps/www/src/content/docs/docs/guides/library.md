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
    alt="The Library of a project called Payments API. Under the Library heading are a sort menu set to Newest, filter, new-folder and Upload buttons, and a search box. It reads 4 files, 3 folders: folder cards release_notes with 2 files, runbooks with 1 file and research with 1 file, then a list of files: ledger-migration-plan.md and checkout_flow_prototype.html, both marked Agent, then pci-compliance-checklist.pdf and payments-architecture.png. Each file shows its size, age and tags such as architecture, ledger, prototype and compliance."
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

## Search

Type in the search box to find files in every folder, not only the one you are in. Search matches
part of a name, so `payout_` finds `payout_report_2026-12.md` and `payout_retry_runbook.md`
wherever they are. Folders are hidden while you search, and the count above the results says how
many matched.

<picture>
  <source media="(max-width: 40em)" srcset="/images/docs/library-search-mobile.png 2x" />
  <img
    src="/images/docs/library-search.png"
    alt="The Library with payout_ typed in the search box. It reads 3 results for payout_ and lists payout_retry_runbook.md, from the runbooks folder, and two payout_report files marked Agent, from the release_notes folder. The top-level files that do not match are gone from the list."
  />
</picture>

How much a search matches depends on the size of the Library:

- **Fewer than 300 files** (the usual case), the page searches every file's name, tags, folder and
  description, and ranks exact and starting matches first. Results update as you type.
- **300 files or more**, the page asks SAM instead, which matches part of the file name only.
  Agents' searches (`list_library_files`) and the [CLI](/docs/guides/cli/) work this way too.

Before 16 December 2026 (release v2026.12.16.2), a search containing `_` found nothing in
libraries over that size and in agents' searches, and folders inside a folder whose name contains
`_` did not appear. Both now work.

## Preview a file

Select a file to preview it over the page. **Open in Library** in a preview opened from elsewhere
(a chat, the Inbox, an idea) takes you to the file here.

| File type                       | Preview                                                                                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Images and video                | Shown in place                                                                                                                                         |
| PDF                             | Shown in the page's PDF viewer                                                                                                                         |
| Markdown                        | Rendered, including [Mermaid diagrams](/docs/guides/chat-features/#diagrams), with a **Source** view                                                   |
| HTML (for example, a prototype) | Runs as an interactive page in an isolated preview that cannot reach the network, with a **Source** view; see [Security](/docs/architecture/security/) |
| Anything else                   | No preview: **Download** it to open it                                                                                                                 |

From the preview you can also **Download** the file, open **Comments** (select words in a
Markdown file to comment on that passage; see [Collaboration](/docs/guides/collaboration/)), and,
for a file an agent added or read, expand the line under its name to see **where it came from**:
the chats and ideas that uploaded, replaced or read it.

## Upload files

Select **Upload** or drop files onto the page. They go into the folder you are in.

- A file can be up to 50 MiB. A project holds up to 10,000 files and 2 GB in total.
- A name must start with a letter or digit and use only letters, digits, spaces, `.`, `_` and
  `-`, up to 255 characters. Rename a file such as `report (1).pdf` before uploading it.
- If the folder already has a file with the same name, the upload is skipped. Upload it under
  another name, or delete the old file first.

Self-hosters can change these limits; see
[Browser Library upload limits](/docs/reference/configuration/#browser-library-upload-limits).

## Your agents and the Library

Agents in the project's workspaces use the Library through their SAM tools:

- `upload_to_library` saves a new file, into a folder and with tags if the agent chooses, and
  `replace_library_file` writes a new version of one.
- `list_library_files` and `download_library_file` let an agent find and read a file you
  uploaded. To hand an agent a file, upload it and tell it the name or folder.
- `display_from_library` shows an existing file in the chat.

When an agent adds, replaces or shows a file, the chat shows it as a document card you can open.
The card keeps working after the workspace is gone; see
[Document cards](/docs/guides/chat-features/#document-cards). The chat's **Related** list and the
idea it worked on link the file too; see [Related work](/docs/guides/chat-features/#related-work).
