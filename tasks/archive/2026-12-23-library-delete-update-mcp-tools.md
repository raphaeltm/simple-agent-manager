# Library delete and update MCP tools

## Problem

The project Library is at its 2048 MB cap (3,115 files, all uploaded by agents), so agent evidence
uploads fail. Agents can list, upload, download, display and replace files, but cannot delete or
reorganise them. Raphaël (2026-12-23): "I want agents to be able to delete and update library
files… ship them to prod asap." A separate, human-approved cleanup will use these tools.

## Research Findings

- MCP tools: definitions `apps/api/src/routes/mcp/tool-definitions-library-tools.ts`, handlers
  `library-tools.ts` (464 lines; new handlers go in a new module, rule 18), dispatch
  `tool-handler-table.ts`, annotations `tool-annotations.ts` (destructive set), summary
  `server-instructions.ts`. Library tools are not grouped (`tool-groups.ts`).
- Services: `deleteFile` / `deleteFiles` (`services/file-library-delete.ts`), `moveFile`
  (`services/file-library-directories.ts`), `updateTags` (`services/file-library.ts`). No service
  updates only the description; `replaceFile` does it as part of content replacement. Add a small
  `updateFileDescription` beside `moveFile`.
- `deleteFiles` takes ids under the D1 bind limit (100, `D1_MAX_BOUND_PARAMETERS`) and binds
  `projectId` too, so chunk at 99 or below.
- REST routes check `requireProjectCapability(..., 'project:update')`. MCP equivalent with
  current-role re-derivation and a JSON-RPC error: `denyWhenMcpActorLacksCurrentProjectCapability`
  (`routes/mcp/orchestration-authority.ts`). The workspace MCP-token lifecycle check
  (`validateActiveWorkspaceMcpToken`) runs for every tool in `authenticateMcpRequest`.
- Debug packages (`/debug-packages/`) are hidden from MCP tokens that fail the Operations read gate
  (`mcpDebugPackageFileAccess`, `debugPackageListOptions`). Delete/update must treat them as not
  found for those tokens.
- Test harness: `tests/helpers/mcp-route.ts` drives the real `/mcp` route over `createSqliteD1`;
  `createSqliteD1WithBindLimit` enforces the bind ceiling.

## Throughput (rule 81)

Per-call cap `DEFAULT_LIBRARY_MCP_BULK_DELETE_MAX_FILES = 500`, admin setting `library.mcpBulkDeleteMaxFiles` (an env var would fail `quality:runtime-tunables`).
Each 90-id chunk: 1 select, 1 R2 batch delete, 2 D1 deletes = 4 round trips; 500 files = 6 chunks,
~24 round trips + 2 selection queries. Outer limit: the 10,000-file project cap = 20 calls, each a
few seconds. The current 3,115-file library clears in 7 calls. Each call reports `remaining`.

## Checklist

- [x] `updateFileDescription` service (project-scoped predicate in read and write)
- [x] `delete_library_file`, `delete_library_files`, `update_library_file` handlers in a new module
- [x] Bulk delete: ids or directory prefix (+ recursive, createdBefore, uploadSource), dryRun, cap,
      count/bytes/file list, `remaining` disclosure, ids not found reported, chunked under bind limit
- [x] Capability `project:update` re-derived per call; debug packages hidden without Operations grant
- [x] Structured audit log per delete/update (project, file id, path, size, task, session)
- [x] Definitions, handler table, destructive annotations, server instructions
- [x] Tests on real SQL through the real `/mcp` route: cross-project attack + owner control per tool,
      capability refusal, dry run exactness, cap/remaining, bind-limit chunking, debug-package hiding
- [x] Docs: api-reference skill, `guides/agents.md`, `guides/library.md`

## Acceptance Criteria

- [x] An agent can delete one file, many files (ids or prefix), and move/rename/describe/tag a file
- [x] Another project's file id returns not found and is untouched (tested on real SQL)
- [x] A member without `project:update` is refused
- [x] Dry run returns exactly what a real run deletes, with count and bytes
- [ ] Staging: an agent deletes and updates files through the new tools
- [ ] Merged, green main CI, release cut, Raphaël asked to approve the production update

## Notes

- Review fixes (security-auditor, cloudflare-specialist, task-completion-validator): criteria re-applied at
  delete time (`deleteFiles` `stillMatching`), partial chunk failure reported, `moveFile` UPDATE scoped by
  project, description cap setting `library.mcpDescriptionMaxLength`, exact debug-package exclusion,
  handler split into `library-manage-shared.ts` / `library-delete-tools.ts` / `library-update-tool.ts`.
- Not covered by a test: a token holding the Operations grant deleting a debug package (needs the full
  Operations-project fixture); the grant path reuses `mcpDebugPackageGrant` as list/download do.
