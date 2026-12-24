# Raise the project Library storage limit to 10 GiB

## Problem

The SAM project's Library reached the 2 GiB per-project limit, which blocked screenshot uploads for
pull requests. Raphaël approved 10 GB on 2026-12-24. R2 storage costs about 1.5 cents per GB per
month, so a project that fills the extra 8 GiB adds roughly 12 cents a month.

## Research

- The limit is `LIBRARY_DEFAULTS.MAX_TOTAL_BYTES_PER_PROJECT` (`packages/shared/src/types/library.ts`).
  Its only reader is `getMaxTotalBytesPerProject` (`apps/api/src/services/file-library-config.ts`),
  and that function's only caller is `uploadFile` (`apps/api/src/services/file-library.ts`). Browser,
  agent (MCP) and debug-package uploads all go through `uploadFile`.
- Nothing else is sized from it. The per-file cap (`UPLOAD_MAX_BYTES`, 50 MiB), the file count
  (10,000) and preview, memory and cleanup limits are separate constants. Project-delete cleanup
  pages by object count, not bytes. Each file is its own R2 object of at most 50 MiB, so the project
  total meets no R2 object limit. The web app shows no storage meter and does not read the constant.
- The refusal text is built from the resolved value, so it reports `10240 MB` without an edit.
- `LIBRARY_MAX_TOTAL_BYTES_PER_PROJECT` is not in `apps/api/wrangler.toml` or `scripts/deploy`, so the
  code default decides. Rule 07: no `[vars]` entry equal to the default, and none is added.
- No reason was found to keep 2 GiB for other self-hosted installations: the limit only bounds
  storage a project chooses to use. The Worker still honours the override, but deploys do not forward
  an Environment variable of that name, before or after this change.
- Outside scope: `replaceFile` checks the per-file cap but not the project total. That was so before
  this change; tracked as SAM Idea
  `01MAJWQW90Y8558SZ94R60WX24`.

## Checklist

- [x] Raise the shared default to 10 GiB
- [x] Update `.env.example`, the `Env` comment, the Library guide and the recent-changes page
- [x] Update the test that pins the old default
- [x] Test the default and the override through the real resolver and the real upload path

## Acceptance criteria

- [x] With no override, the resolver returns 10 GiB (`file-library-storage-limit.test.ts`)
- [x] A project holding more than 2 GiB can upload; one byte past 10 GiB is refused (same file)
- [x] The environment override still wins (same file)

Staging verification (deployed Worker has no override, and an upload succeeds) is recorded in the PR.
