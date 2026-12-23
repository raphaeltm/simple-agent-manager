# Remove the Library's 500-folder limit and fix LIKE escaping

> **Reconciliation 2026-12-21 (weekly queue audit): SHIPPED, archived.** PR #3166 merged
> 2026-12-16 (`fix(library): remove the 500-folder cap and match underscores literally`).
> `getMaxDirectoriesPerProject` and `LIBRARY_MAX_DIRECTORIES_PER_PROJECT` no longer appear in
> `apps/` or `packages/`. Library LIKE filters go through `apps/api/src/services/file-library-like.ts`
> with `ESCAPE '\'`. Every checklist item and criterion was already ticked. Staging was waived
> for this task by Raphaël (quoted below).

## Problem

The project Library refuses uploads into a new folder once a project has 500 distinct folders
(`LIBRARY_MAX_DIRECTORIES_PER_PROJECT`, default 500). The daily blog task hit it on 2026-12-16
(idea `01M9ZT4T6R7VR622QYE3XRDGWR`). A folder is not a stored object: it is the `directory`
string on each `project_files` row, so the cap protects no cost. Usage is already bounded by
`MAX_FILES_PER_PROJECT` (10,000) and `MAX_TOTAL_BYTES_PER_PROJECT` (2 GB).

The cap did bound one thing: `listDirectories()` loads every distinct folder path under the
parent (`LIMIT maxDirs + 1`) to build the tree. Removing only the upload check would make the
tree silently drop folders past 501.

Raphaël (inbox reply, 2026-12-16): "Just do it yourself pls. I think you can skip staging for a
fix like this too." Staging waived for this task only.

## Adjacent bug found

Library LIKE filters escape `%`/`_` with a backslash but issue no `ESCAPE` clause. SQLite has no
default escape character, so `\_` matches only a literal backslash-underscore (verified with
`node:sqlite`). Effects: filename search containing `_` finds nothing; recursive listing and the
child-folder list under any folder whose name contains `_` return nothing.

## Checklist

- [x] Remove the upload folder-count check, `getMaxDirectoriesPerProject`, the env field,
      `LIBRARY_DEFAULTS.MAX_DIRECTORIES_PER_PROJECT` and the runtime-tunables baseline entry
- [x] `listDirectories()` returns immediate children computed in SQL (no cap); search path
      reads distinct folders without a cap (bounded by the 10,000-file cap)
- [x] All Library LIKE filters use `escapeSearchQueryForLike` + `ESCAPE '\'`
- [x] Real-SQLite tests: upload into folder 501+ succeeds; the file-count cap still refuses;
      root and nested listing with more than 500 folders; search past 500; underscore folder,
      recursive listing and filename search; wildcard controls (`/myxdir/` not matched by `/my_dir/`)
- [x] Update the library I/O budget snapshot
- [x] Docs: none reference the folder limit (checked with grep)
- [x] Review follow-ups: folder prefixes use an exact, case-sensitive index range
      (`startsWith`), for the tree and for recursive listing; stale test mock removed; more
      than 500 folders exercised on D1 through the route

## Acceptance Criteria

- [x] Uploading to a new folder in a project with 500+ folders succeeds
- [x] The folder tree and folder search show every folder
- [x] Underscores in folder names and file searches work
- [x] File-count and storage limits are unchanged

## Verification Notes

- Staging waived by Raphaël for this task (inbox reply quoted above). Verified locally on
  better-sqlite3 and on D1 in workerd through the combined app.
- New tests fail on the pre-fix code (7 of 8 in `file-library-folders.test.ts`; the passing one
  is the file-cap control), and each fix was reverted once to confirm its test goes red.
- Cost: `GET /directories` is one query after project access. The child query seeks
  `(project_id, directory)` within the parent's range; folder search reads one row per distinct
  folder in the project. Both are bounded by the per-project file cap (default 10,000).
  Uploads drop from 13 to 12 D1 operations (cold) and 10 to 9 (warm).
