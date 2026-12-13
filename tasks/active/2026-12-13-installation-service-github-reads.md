# Installation service: reliable GitHub reads and service logs

## Problem

On 2026-12-13 the staging 2 installation service (`sam-maintenance-1f8f98c50b3204db`, code
472c847) failed "Check for an update" twice. The first attempt said "Source compatibility could
not be checked": compare or raw reads failed. The second said "Could not check releases":
`GET api.github.com/.../releases/latest` returned non-OK. All of these reads are anonymous
fetches from Cloudflare's shared Worker egress, which GitHub limits to 60 REST calls per hour
per IP. Updates are the only way a service receives new code, so a service that cannot reach
GitHub can never be fixed by an update. The service Worker has observability off and logs
nothing, so nobody can tell which call failed.

## Research findings

- `apps/installer/src/service/jobs.ts` `updatePreview()` calls REST `releases/latest`, then
  `commits/<tag>`, then `checkSource()` -> `verifySource()`.
- `apps/installer/src/service/source-policy.ts` `verifyAt()`: REST `compare` (forward-only),
  raw HEAD (GitHub knows the commit, first install with internal repo), raw protocol JSON and raw
  HEAD of the entrypoints (when there is no internal repo). `json()` is also used by
  `main-integrity.ts` `onUpstreamMain()` (REST compare against `main`).
- Every failure collapses to `source-unavailable`, so the page cannot say which check failed.
- git protocol v2 `ls-refs` on `https://github.com/<repo>.git/git-upload-pack` with
  `ref-prefix refs/tags/v` and `peel` returns all release tags plus their peeled commits in one
  8 KB response (verified with curl, 2026-12-13). It does not use the REST quota.
- Releases are annotated `vYYYY.MM.DD[.N]` tags pushed by `.github/workflows/release.yml`
  immediately before `gh release create`.
- Cloudflare Artifacts REST has no compare or merge-base endpoint. `/log?ref=&limit=&offset=`
  returns full commit records (`hash`, `parents`, ~2.2 KB each), about 0.3 s per page (probed on
  the staging account, 2026-12-13). A commit present in the internal repo has its whole history
  there (git objects are closed under ancestry), so walking the log of the new commit proves or
  disproves that the installed commit is an ancestor.
- Uploads: `provision.ts` `uploadMaintenance()` and `script-upload.ts`
  `serviceUpdateMetadata()` (self-update) set no `observability`, so Workers Logs is off.
- Owner routes live in `coordinator.ts` `ownerAction()` behind the owner session and the
  same-origin check. The service holds `CF_API_TOKEN` with Workers Scripts write (self-update
  uses it), so it can set its own Worker secret.

## Decision

1. Latest release: git smart-HTTP `ls-refs` (no REST quota). The newest `vYYYY.MM.DD[.N]` tag's
   peeled commit. Condition: "the newest published release". Signal: "the newest release tag".
   They diverge only between the tag push and `gh release create` in release.yml, or if a release
   is deleted and its tag kept. The commit is still pinned, forward-only checked, protocol
   checked and shown to the owner for approval.
2. Forward-only check: the internal repo's log when it holds the new commit, walked within a
   time budget; GitHub compare when it cannot answer in time.
3. File reads: the internal repo when it holds the commit (unchanged), else raw GitHub.
4. All remaining GitHub reads: bounded retry with backoff inside a per-check time budget,
   failure logging, and an optional owner-provided GitHub token (sent to api.github.com and
   raw.githubusercontent.com only).
5. The token: a Worker secret `GITHUB_READ_TOKEN`, set and removed on the service page
   (owner-only), checked against GitHub before it is stored, never shown or logged. Classic
   tokens carrying any scope are refused (no scope is needed to read a public repository).

## Implementation checklist

- [ ] `github-read.ts`: retrying GitHub fetch with named check classes, rate-limit header
      parsing, budget, structured failure logs (no tokens, no URLs with credentials)
- [ ] `github-read.ts`: `latestRelease()` via ls-refs with pkt-line parsing and size bound
- [ ] `internal-repo.ts`: bounded ancestry walk over `/log`; log failed Artifacts reads
- [ ] `source-policy.ts`: use the reader; internal ancestry first; carry the failing check and
      cause in `source-unavailable`; security properties unchanged
- [ ] `jobs.ts`: release via ls-refs; page names the failing check
- [ ] `agent-deploy.ts` / `main-integrity.ts`: use the reader (token + retry)
- [ ] Owner GitHub token: route, page section, validation, Worker secret write/remove
- [ ] Observability enabled on provision upload and self-update upload
- [ ] Staging smoke: observability on the throwaway service after provision and after update
- [ ] Tests: 429/403-rate-limit/5xx/timeout retried then named; no secret in logs; source-policy
      behaviour unchanged; ls-refs parsing; ancestry walk; token route
- [ ] Docs: installer guide (update check, GitHub token), README
- [ ] Live check of ls-refs and Artifacts ancestry against real services (read-only)

## Acceptance criteria

- [ ] An update check does not call the REST API to find the latest release
- [ ] A rate-limited read is retried within budget, then the page says "GitHub refused the
      request (rate limited)" with the failing check, distinct from "does not support this
      installer protocol"
- [ ] Each failed outbound read logs check class, status and rate-limit headers, and nothing secret
- [ ] Newly provisioned and self-updated services have Workers observability enabled
- [ ] Existing source-policy tests pass unchanged
- [ ] `pnpm --filter @simple-agent-manager/installer typecheck lint test build` pass; installer
      staging deploy from the branch passes

## Constraints

- Do not deploy through or reconfigure the real staging services. Tell the parent chat before
  merging.
