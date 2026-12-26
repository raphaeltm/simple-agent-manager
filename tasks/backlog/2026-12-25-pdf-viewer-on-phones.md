# The PDF viewer is not verified on phone browsers

## Problem

SAM shows a PDF by pointing an `iframe` at the file and leaving the rest to the browser's
built-in PDF viewer (`PdfPreview` in `apps/web/src/components/library/FilePreviewContent.tsx`).
Phone browsers differ here. Some show only the first page in a frame, some show nothing, and
some offer a download instead. `PdfPreview` falls back to a **Download** button only when the
frame reports an error or does not load within its timeout, so a frame that loads but shows a
blank or one-page view gets no fallback.

## Context

Raised on 2026-12-25 while reviewing inbox v2 slice 4. `PdfPreview` is shared: the Library
preview uses it, and sent files in a chat and in the inbox now use it too
(`apps/web/src/components/sent-attachments/SentAttachmentDialog.tsx`). The Playwright audit for
that slice ran at a phone viewport (375x667) in a desktop browser engine, which does not show
what Safari on iOS or Chrome on Android do with a framed PDF.

## Acceptance criteria

- [ ] Open a multi-page PDF from the Library, from a sent chat message and from an inbox reply on
      a real iOS Safari and a real Android Chrome. Record what each shows (all pages, scrolling,
      zoom), with screenshots in the SAM Library.
- [ ] Decide on a fallback where the built-in frame is not usable: open the file in a new tab,
      offer the download first, or render pages in the app.
- [ ] The chosen fallback is the same in the Library and for sent files, because both use
      `PdfPreview`.
- [ ] `apps/www/src/content/docs/docs/guides/library.md` and
      `apps/www/src/content/docs/docs/guides/chat-features.md` say what a phone shows.
