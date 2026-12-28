# Kept chat attachments and Library previews are re-read on every open

## Problem

Every read of a file a person sent in a chat is answered with `Cache-Control: private, no-store`
(`inlinePreviewResponseHeaders` and `downloadResponseHeaders` in
`apps/api/src/services/file-serving-policy.ts`). The browser keeps nothing, so each time a chat or
an inbox item is opened, every thumbnail, PDF cover and video frame under its messages is read
from R2 again through the Worker. Library previews use the same headers and have the same cost:
`GET /api/projects/:id/library/:fileId/preview` (`apps/api/src/routes/library.ts`) reads and
decrypts the whole stored file on every request and sends no `ETag`.

## Context

Found on 2026-12-25 while reviewing inbox v2 slice 4 (sent files that open again,
`apps/api/src/routes/chat-attachments.ts`), and for Library previews on 2026-12-24 by the
performance and Cloudflare reviews of PR #3261. The web app already bounds the cost on its side
(size ceilings, three reads at a time, covers kept for five minutes), so this is an efficiency
follow-up, not a defect. `2026-12-24-library-preview-conditional-requests` was merged into this file
on 2026-12-28.

`no-store` was chosen on purpose for private files: nothing is left in a browser cache after access
to the project ends. Allowing revalidation (`ETag` with `If-None-Match`, `private, no-cache`) keeps
the access check on every read and saves the bytes, but it leaves a copy on the device. That is a
security decision, and it should be the same for kept chat attachments and Library previews.

A kept chat attachment never changes after it is written, so its R2 etag is a stable validator.
A Library file can be replaced; a card's read URL for one already carries a `version` that
changes when the bytes do (`FileSource` in `apps/web/src/components/file-card/file-still.ts`), and
its `updatedAt` can serve as the validator.

## Acceptance criteria

- [ ] Decide whether private file reads may be revalidated from a browser cache, and record the
      decision in `apps/www/src/content/docs/docs/architecture/security.md`. One policy for kept
      chat attachments and Library previews. The decision covers private caching of
      version-addressed Library reads (`?v=`) too.
- [ ] If revalidation is allowed: both routes send a validator and answer `304` to a matching
      conditional request, after the same access check as a full read and before storage is read.
- [ ] A test shows a caller who has lost access gets no `304` and no bytes.
- [ ] A test shows a replaced Library file is not served from a stale validator or a cached copy.
- [ ] The measured effect is stated in the PR: requests, round trips (rule 60) and bytes for
      reopening a chat with several sent pictures, before and after.
