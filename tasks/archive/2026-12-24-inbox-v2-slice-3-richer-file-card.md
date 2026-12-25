# Inbox v2, slice 3: one richer file card for chat and inbox

Third of five slices of the approved Inbox v2 proposal (Library file `01MAK5JBV8QGGZPADQ4A214RDA`,
inbox item `ask:01MAK5MPP5N7K7N290HKVZR7BA`). Raphaël approved every recommended option on
2026-12-24: "Go ahead and build it and ship it when green." Slice 1 merged as #3256, slice 2 as
#3259.

## Problem

Proposal problem 8: there are no picture previews for PDFs or videos anywhere, chat included.
The chat's file card has a thumbnail for images and a text snippet for markdown; every other
file is an icon. The inbox card (slice 1) shares that body, so it has the same gap. The
composer's attachment cards classify files with their own code and their own look, so a file
looks one way while you attach it and another once it is in a conversation. An agent also has
no way to put a chart "here, where I am talking about it": the inbox renders markdown, but an
image in the text only works as a raw URL to some other site.

## What this slice delivers

- One set of card parts (`apps/web/src/components/file-card/`) used by the inbox, the chat's
  document card and the composer:
  - a picture tile: an image, or a video frame with a play mark and its length;
  - a summary row: a cover or a typed icon, the name on up to two lines, then one line of
    facts ("PDF · 17 pages · 2.4 MB", "Video · 0:40 · 6.6 MB", "Audio · 0:22 · 1.1 MB");
  - the compact row the files panel uses.
- One classification for a file's icon, badge and type word: `attachment-kind.ts`, which the
  Library card's separate `getFileIcon` copy stops being used for on cards.
- PDF covers and video posters are drawn in the browser (decision D5). The PDF code is a
  separate chunk that loads only when a PDF card is on screen.
- Inbox: pictures and videos show as pictures; two or more next to each other share a
  two-column grid; documents are cards.
- Media inside the text (decision D4): `![caption](library:<fileId>)`, or the same syntax with
  a link to the file in this app's Library, shows the image or video between paragraphs with its
  caption. In the inbox an image from anywhere else stays a plain link and is never loaded.
- Agent guidance says how to embed, and to embed only what the reader needs to see while
  reading.

Not in this slice: previews of the person's own attachments after sending (slice 4), Context
with the chat renderer (slice 5), playing audio from the Library (the preview route does not
serve audio; slice 4 needs a player for voice notes and brings it), embedded files in "Files in
this item" (the list is built from links on the server; an embed is part of the text).

## Research findings

- `LibraryFileCardBody` (`apps/web/src/components/library/LibraryFileCard.tsx`) is the body
  split out in slice 1. Callers: `DocumentCard` (chat tool card) and `InboxFileLinkCard`
  (`apps/web/src/components/inbox/InboxLinks.tsx`). It uses `getFileIcon`
  (`components/library/types.tsx`), a second classification next to
  `describeAttachment` (`components/project-chat/attachments/attachment-kind.ts`). Rule 24:
  one classification. `describeAttachment` only reads `file.name` and `file.type`.
- The composer list (`ComposerAttachmentList.tsx`) draws local `File`s: square image thumbs,
  cards with an icon tile, name and size or line count, upload ring, remove button.
- The Library preview route (`GET /api/projects/:id/library/:fileId/preview`,
  `apps/api/src/routes/library.ts`) serves images, PDF, markdown, HTML (as text) and video,
  refuses audio and anything above `FILE_PREVIEW_MAX_BYTES` (50 MB), and answers byte ranges.
  Every request, ranged or not, reads and decrypts the whole stored file in the Worker. The
  card's image tier already reads files up to `FILE_PREVIEW_INLINE_MAX_BYTES` (10 MB). So a
  cover or poster costs one full read per request: gate it on the card being on screen and on
  the same 10 MB ceiling, and never start it for a compact row.
- `<video preload="metadata">` asks for the head of the file (one or two ranged requests) and
  reports `duration`; with `#t=0.1` the element shows a frame. Used as the poster directly, no
  canvas, so no cross-origin read is needed (the API URL carries the session cookie, as the
  image tier and `VideoViewer` rely on today).
- No PDF library exists in the repo. `pdfjs-dist` 6.5.438 (Mozilla) is added to `apps/web`,
  recorded in `scripts/quality/direct-dependency-evidence.json`. A plain `pnpm add` re-resolved
  unrelated peers (zod under `ai`, `better-auth`, `@mastra/core`); the lockfile change is
  limited to the `pdfjs-dist` entries and its optional `@napi-rs/canvas` packages, and
  `pnpm install --frozen-lockfile` accepts it.
- The web app's only CSP is `frame-ancestors 'none'` (`apps/web/public/_headers`), so a module
  worker from the app's own origin is allowed.
- `MARKDOWN_COMPONENTS` (`apps/web/src/components/MarkdownRenderer.tsx`) has no `img`
  override: any `https` image in any markdown loads today. The object is hoisted on purpose
  (rule 64); a new override must close over nothing and read what it needs from context.
  `MarkdownLink` already turns a link to a Library file in this app into an in-place preview
  (`parseLibraryFileHref`, `LibraryFileLink`). `react-markdown` drops URL schemes it does not
  know, so `library:` needs a `urlTransform` that lets it through for image sources only.
- An image is phrasing content inside a `<p>`. A paragraph made only of images is rendered as a
  block (a grid when there are several) by the `p` override, read from the node, not by
  splitting the source text.
- Inbox text is rendered by `RenderedMarkdown` in `InboxItemView` (the ask) and
  `InboxConversationTurns` (responses, comments). Chat messages use the `acp-client` renderer,
  which this slice does not change.
- Agent guidance lives in `INBOX_TURN_END_INSTRUCTION`
  (`apps/api/src/routes/mcp/instruction-inbox-guidance.ts`, size-pinned by tests) and the
  `why` / `body` field descriptions of the inbox tools
  (`apps/api/src/routes/mcp/tool-definitions-inbox-tools.ts`).
- Existing coverage to extend: `apps/web/tests/unit/components/` (`markdown-*.test.tsx`,
  `composer-attachment-previews.test.tsx`, inbox link tests), Playwright
  `inbox-files-updates-audit.spec.ts`, `project-chat-document-card-audit.spec.ts`,
  `project-chat-composer-audit.spec.ts`.

## Work bounds (rule 81) and request cost (rule 60)

Revised after review (see "Review outcomes" below).

- A read for a card starts only for a card that is on screen, and never for a compact row.
- Ceilings: a Library picture or PDF is read whole, so only up to 3 MiB
  (`VITE_FILE_STILL_MAX_BYTES`). A video is asked for its head, up to the 10 MB inline ceiling
  (`VITE_FILE_PREVIEW_INLINE_MAX_BYTES`). A PDF or video of unknown size is not read. Above the
  ceiling the card is the typed icon and its facts.
- The request states the ceiling (`?maxBytes=`), and the preview route refuses a larger file
  before reading storage. The size a card was told can describe an earlier version of the file.
- At most 3 Library reads at once (`VITE_FILE_STILL_MAX_CONCURRENT_READS`). Each read reserves
  its size plus 256 KiB of the API's 50 MiB per-isolate budget, so three video reads at the
  ceiling hold about 31 MiB. A turn ends when the read settles or after 20 s
  (`VITE_FILE_STILL_READ_TIMEOUT_MS`); the read itself is not cancelled.
- One retry: a picture or frame that will not draw, or a cover read refused with 429 or 503, is
  tried once more after 2 s (`VITE_FILE_STILL_RETRY_DELAY_MS`), then the card keeps its icon.
- PDF: one `GET preview` per cover, first page only, drawn 240 px wide and at most 960 px tall,
  one page at a time, each within 10 s (`VITE_PDF_COVER_DRAW_TIMEOUT_MS`). The 32 newest covers
  are kept for 5 minutes (`VITE_PDF_COVER_CACHE_TTL_MS`), then read again.
- Throughput at the outer limit: an item with 30 PDFs at the ceiling reads at most 90 MiB, three
  at a time, only as the reader scrolls past them. 30 PDFs built to be slow take at most
  30 x 10 s, one after another; a cover asked for later waits for them. The files panel reads
  none.
- Request cost: the preview route's round trips are unchanged (about six D1 reads and one R2
  read). The new `maxBytes` check adds none and can only remove the R2 read.

## Implementation checklist

### Dependency

- [x] `pdfjs-dist` in `apps/web/package.json`, lockfile limited to its own entries
- [x] `scripts/quality/direct-dependency-evidence.json` entry; `pnpm quality:direct-dependency-evidence`

### Shared card parts (`apps/web/src/components/file-card/`)

- [x] `describeAttachment` in `attachment-kind.ts` takes a `FileIdentity` (`{ name, type }`), so
      one function classifies a browser `File` and a Library file's stored name and type
- [x] `file-facts.ts`: type word, pages, length, size on one line; `formatMediaDuration`
- [x] `useInView` (IntersectionObserver, latching; visible when the API is missing; 200 px
      ahead, also inside a scrolling pane where the browser supports `scrollMargin`)
- [x] `pdf-cover.ts`: lazy `pdfjs-dist` chunk and worker, first page to an image, page count,
      bounded in-memory cache, one read per file however many cards ask
- [x] `file-still.ts`: what may be drawn for a file (`stillKindOf`, with the size ceiling), the
      source URL, the PDF cover hook, audio length for a local file; 404 reports the file gone
- [x] `FileStillTile`, `FileSummaryRow`, `FileThumb` (cover, thumbnail or typed icon tile)
- [x] `LibraryFileCardBody` removed; cards no longer use `getFileIcon`. The Library page's own
      list and grid (`FileListItem`, `FileGridCard`) still use it: they are not cards and this
      slice does not restyle the Library page

### Inbox

- [x] `InboxLinks`: pictures and videos as tiles, neighbours in a two-column grid, documents as
      cards with a cover; tombstones kept; compact rows read nothing
- [x] Files panel rows use the compact row with the typed icon and the type word

### Chat

- [x] `DocumentCard` uses the shared parts: cover for a PDF, frame and length for a video,
      picture for an image, markdown snippet kept
- [x] `ComposerAttachmentList` uses the shared parts for local files (cover, frame, lengths)

### Media inside text

- [x] `MarkdownEmbedScope` (the project the text belongs to). Inside it, an image that is not a
      Library file is a plain link; there is no option to load it
- [x] `img` override and image-only paragraphs in `MARKDOWN_COMPONENTS`, hoisted, plus a
      `urlTransform` that lets `library:<fileId>` through for image sources only
- [x] The generic `LibraryFileCard` shows an embed: reads the file with the reader's access;
      image or video in place with its caption; another type as a card; gone or forbidden says so
- [x] The inbox thread provides the scope (`InboxConversation`)

### Agent guidance

- [x] How to embed, and when, in the `why` field description and the `respond` method summary
      of `inbox_write`. Not in `INBOX_TURN_END_INSTRUCTION`: that text is in every session, and
      the syntax is only needed while writing an item
- [x] Docs that describe inbox items or the file card updated (rule 01): `guides/inbox.md`,
      `guides/chat-features.md`

### Tests

- [x] Unit: facts and durations; classification of local and Library files
- [x] Unit: gates (off screen, over the ceiling, compact) proven with a driven observer; each
      guard deleted once to see its test fail (rule 62): 43 of 43 deletions caught
- [x] Unit: PDF code is not imported until a PDF card is on screen; one read for two cards of
      the same file; failure falls back to the icon; 404 reports gone
- [x] Unit: markdown: Library embed in scope; outside image in the inbox is a link and no
      `<img>` requests it; outside the inbox unchanged; `javascript:` and other schemes still
      dropped; node identity survives a parent re-render (rule 64)
- [x] Unit: inbox grid grouping, document cards, tombstones; chat card; composer cards
- [x] Playwright (375, 1280 and 320): inbox item with pictures, a video, PDFs, a CSV, files
      over the ceiling, a damaged PDF, a gone and a forbidden file; embeds in the ask and in a
      response; chat document cards; composer with a PDF and a video. Measured: grid tiles side
      by side, the cover and the frame have pixels, the PDF chunk is requested only once a PDF
      card is on screen, nothing is asked of another site, no overflow
- Capability on staging (not a box to tick here): a real agent files an item with a PDF, a video
  and an embed; the covers, frame, length and embed show, and each opens the Library preview.
  It is run against the PR head before merge. The record is PR #3261's Staging Verification
  section and its video, which the required check enforces.
- [x] Playwright at 375x667: the chat's document card audit reaches each card by scrolling, since
      the taller cards put the PDF outside what a short screen draws at first (`wheelUpTo`)

## Task completion validation (2026-12-24, head 0c9e417c5)

PASS, no critical or high finding. What it raised, and what was done:

- Tapping a video had no test: the audit now taps the frame, and the preview's player plays
  (`currentTime` advances).
- The composer's audio length had no test: added, with the guard deleted once to see it fail.
- The chat card audit was quarantined in CI: it passes in CI mode (three runs), so it is out of
  the quarantine list. The composer audit stays quarantined for the provisioning test below;
  its new test was run locally.
- A PDF or video of unknown size was read (the ceiling only applied to a known size): it is no
  longer read. A picture of unknown size is still shown, as before this slice.
- A lone portrait picture: the audit now asserts it is narrower than tall, not only capped.
- Not changed: a chat card's cover is kept per file and size for the page's lifetime, so a PDF
  replaced by one of the same byte size shows the old cover until the page reloads. A chat tool
  card is a record of what the agent showed at that moment.

## Review outcomes (2026-12-24, after head d222dddc3)

Eight local reviewers and CodeRabbit. Three HIGH findings, all fixed:

- Security: a full app link in an embed took its project from the text, so a crafted link made
  the reader's browser send a signed-in GET to a path the agent chose. Embeds now only show a
  file of the item's own project, ids must look like ids (`parseLibraryFileHref`), and the URL
  builders encode the project id.
- Architecture: the inbox file list regrouped when a neighbour's facts arrived, taking a card
  off the page and putting it back. It is one flat list with stable keys now.
- Performance: whole pictures and PDFs up to 10 MiB were read on scroll. Bounds as above.

Also fixed: at most three reads at once with one retry, serial and time-limited cover drawing,
a bounded cover height, covers re-read after five minutes, a failed picture taking the full row,
a failed picture or stale page count not outliving a replaced file, a replaced file asked for
again (`v=` on the read URL), nested links in text, video tiles named as videos, long names and
captions wrapping, a deleted PDF in the inbox becoming the tombstone, and the docs.

Accepted, not changed:

- A card is a typed card for a moment before its facts say it is a picture (one small request).
- A video frame that never arrives leaves a dark tile that still opens the preview.
- In chat, a deleted picture or video shows an icon card, not the tombstone (as before).
- An older chat card of a PDF replaced with one of the same byte size shows the kept cover for up
  to five minutes. The "Document updated" card always draws the file as replaced.
- A `library:` embed in the chat's inbox item card shows its caption only.
- Covers are kept by a small cache in `pdf-cover.ts`, not TanStack Query: they are derived
  pictures shared by in-flight reads, bounded by count and age, and never persisted.
- A chat picture between 3 and 10 MB is now a typed card that opens the preview (it was shown
  inline before this slice).

Follow-ups filed:

- `tasks/backlog/2026-12-24-mermaid-image-nodes-load-third-party-images.md`
- `tasks/backlog/2026-12-24-library-preview-conditional-requests.md`

## Found while testing

- `project-chat-composer-audit.spec.ts`, "restored provisioning session shows staged progress",
  fails on `main` too (checked against `b1aef6166`'s own sources). The spec is quarantined in
  CI. Filed: `tasks/backlog/2026-12-24-composer-audit-provisioning-progress-test-fails.md`.
- An opened inbox item holds its opening turn in place until the reader touches the page
  (`holdOpeningTurn`, slice 1). Media in the ask above that turn is off screen and is not read
  until the reader scrolls up to it. The audit scrolls the way a reader does.

## Acceptance criteria

1. A PDF card shows its first page, its page count and its size, in the inbox, in the chat and
   in the composer. (unit, Playwright, staging)
2. A video shows a poster frame with a play mark and its length; tapping opens the existing
   preview, which plays it. (unit, Playwright, staging)
3. The PDF code is fetched only when a PDF card is on screen. (unit, Playwright request log)
4. Nothing is read for a file over 10 MB, for a card that is off screen, or for a files panel
   row. (unit)
5. Two or more pictures next to each other share a grid; a lone portrait picture is not
   stretched across the column. (Playwright coordinates)
6. `![caption](library:<fileId>)` in an ask or a response shows the file in the text with its
   caption; an image URL from another site in the inbox is a plain link and is not requested.
   (unit, Playwright, staging)
7. A deleted or inaccessible file says so, as a card and as an embed. (unit, Playwright)
8. The composer, the chat card and the inbox use the same parts and the same classification.
   (code: one `describeAttachment`, no `getFileIcon` on cards)
9. No horizontal overflow at 375 px with long names. (Playwright `assertNoOverflow`)

## References

- Proposal sections 3.2 (one file card), 3.3 (media inside the text), 5 (build plan), 6 (D4, D5)
- Rules 17, 24, 48, 56, 59, 60, 62, 64, 80, 81, 82
- Prototype (not to ship): `apps/web/src/pages/inbox-v2-prototype/FileCard.tsx` on the internal
  experiments branch
