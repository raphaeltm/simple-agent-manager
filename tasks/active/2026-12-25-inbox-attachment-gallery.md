# Page through every file of an inbox conversation

Approved by Raphaël on 2026-12-25 ("Ship it!") after the prototype video.

## Problem

Opening a file in the inbox paged only through that one message's files, or not at all. To see an
earlier picture the reader had to close the viewer, scroll and open the other one.

## Research

- The Library viewer is app-level and lives in history state (`LibraryPreviewProvider`), so paging
  can replace the entry and one Back still closes it.
- A file a person sent opened in another viewer (`SentAttachmentDialog`) in another frame.
- `FilePreviewModal` is remounted per file, so a half-written comment would be lost by paging.
- React Router applies a navigation after the call, so quick presses stepped from the old file:
  five presses 0 to 60 ms apart lost some (measured; 100 ms and above did not).
- An inbox conversation loads old turns on request (`useInboxConversation`).

## Checklist

- [x] One gallery per conversation, ordered by the cards' place on the page (`file-gallery.ts`,
      `FileGalleryScope`)
- [x] Arrow keys and buttons page across the ask, responses, replies and pictures in the text; the
      ends stop
- [x] The page underneath follows, and closing lands on and marks the last file
- [x] Turns not loaded yet are read while a file is open, bounded (`useInboxGalleryPages`)
- [x] Paging holds while a comment or reply is half-written (`useHoldForUnsentText`)
- [x] Sent files open in the Library viewer's window (`PreviewShell`)
- [x] Quick presses each move one file
- [x] The image spinner stays centred once the picture's size is known
- [x] User guide (`guides/inbox.md`)

## Acceptance criteria

- [x] Left from the newest message's first file reaches every earlier file, and closing shows the last one
      (`inbox-attachment-gallery.spec.ts`, `file-gallery.test.tsx`)
- [x] A half-written comment is never paged away (same spec, proven to fail without the guard)
- [x] A sent file's window and buttons are in the same place as an agent file's (same spec)
- [ ] Verified on staging, with an annotated video

## Not included

- Files inside a folded Context, and in "Files in this item", are not in the order.
- Swiping on a phone; the buttons page there.
