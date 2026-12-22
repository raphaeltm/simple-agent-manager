# Library upload silently skips a file whose name already exists

## Problem

In the project Library, uploading a file whose name matches a file already in the current folder
does nothing: `handleFiles` in `apps/web/src/pages/ProjectLibrary.tsx` hits
`if (existing) continue;` with no upload chip, toast or message. The user sees no error and no
new version, and may think the upload worked.

The web API client has `replaceLibraryFile()` (`apps/web/src/lib/api/library.ts`, `PUT
.../library/:fileId/replace`), but no UI calls it, so people cannot replace a file from the
browser at all; only agents can (`replace_library_file`).

## Context

Found while writing the Project Library guide (`apps/www/src/content/docs/docs/guides/library.md`),
which documents the current behavior: rename the file or delete the old one first.

## Acceptance Criteria

- [ ] Uploading a same-name file tells the user, and offers to replace the existing file
- [ ] Replace uses the existing replace route, or the unused client function is removed
- [ ] Behavioral test through the real upload handler for the duplicate case
- [ ] The Library guide's Upload files section is updated
