# Remove the Library's 500-folder limit and fix LIKE escaping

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

- [ ] Remove the upload folder-count check, `getMaxDirectoriesPerProject`, the env field,
      `LIBRARY_DEFAULTS.MAX_DIRECTORIES_PER_PROJECT` and the runtime-tunables baseline entry
- [ ] `listDirectories()` returns immediate children computed in SQL (no cap); search path
      reads distinct folders without a cap (bounded by the 10,000-file cap)
- [ ] All Library LIKE filters use `escapeSearchQueryForLike` + `ESCAPE '\'`
- [ ] Real-SQLite tests: upload into folder 501+ succeeds; the file-count cap still refuses;
      root and nested listing with more than 500 folders; search past 500; underscore folder,
      recursive listing and filename search; wildcard controls (`/myxdir/` not matched by `/my_dir/`)
- [ ] Update the library I/O budget snapshot
- [ ] Docs: none reference the folder limit (checked with grep)

## Acceptance Criteria

- [ ] Uploading to a new folder in a project with 500+ folders succeeds
- [ ] The folder tree and folder search show every folder
- [ ] Underscores in folder names and file searches work
- [ ] File-count and storage limits are unchanged
