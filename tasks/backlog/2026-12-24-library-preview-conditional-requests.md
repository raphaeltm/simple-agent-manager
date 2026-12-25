# Library preview: answer a repeated read without reading the file

## Problem

`GET /api/projects/:id/library/:fileId/preview` (`apps/api/src/routes/library.ts`) reads and
decrypts the whole stored file on every request, sends `Cache-Control: private, no-store`, and
has no `ETag`. File cards (Inbox v2 slice 3) read a picture, a video's head or a PDF for its
cover when a card comes on screen. A chat list that mounts cards again as the reader scrolls,
and the preview opened from a card, read the same file again each time.

## Context

Raised on 2026-12-24 by the performance and Cloudflare reviews of PR #3261. The web app bounds
the cost on its side (size ceilings, three reads at a time, covers kept for five minutes), so
this is an efficiency follow-up, not a defect.

## Acceptance Criteria

- [ ] The preview response carries a validator tied to the file's version (its `updatedAt`).
- [ ] A conditional request that matches is answered `304` before storage is read, after the
      same access checks as today.
- [ ] Private caching is allowed for a version-addressed request (`?v=`), with a test that a
      replaced file is not served from a cached copy.
- [ ] Round trips for a repeated read are counted before and after in the PR (rule 60).
