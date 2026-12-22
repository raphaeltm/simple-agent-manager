# Library upload silently skips a file whose name already exists

## Problem

In the project Library, uploading a file whose name matches a file already in the current folder
does nothing: `handleFiles` in `apps/web/src/pages/ProjectLibrary.tsx` hits
`if (existing) continue;` with no upload chip, toast or message. The user sees no error and no
new version, and may think the upload worked.

The web API client has `replaceLibraryFile()` and `moveLibraryFile()` (`apps/web/src/lib/api/library.ts`, `PUT
.../library/:fileId/replace`), but no UI calls either, so people cannot replace, rename or move a file
from the browser at all; only agents can replace (`replace_library_file`).

Related gaps in a Library of 300 files or more (the server path in `loadServerFiles`): each folder
view and search shows at most `LIST_DEFAULT_PAGE_SIZE` (50) files with no way to load more, and
search covers only the current folder and its subfolders. Neither search results nor the file
preview say which folder a file is in.

## Context

Found while writing the Project Library guide (`apps/www/src/content/docs/docs/guides/library.md`),
which documents the current behavior: rename the file or delete the old one first.

## Acceptance Criteria

- [ ] Uploading a same-name file tells the user, and offers to replace the existing file
- [ ] Replace and move/rename use the existing routes, or the unused client functions are removed
- [ ] Large libraries can page past 50 files, and search results and the preview show each file's folder
- [ ] Behavioral test through the real upload handler for the duplicate case
- [ ] The Library guide's Upload files section is updated
