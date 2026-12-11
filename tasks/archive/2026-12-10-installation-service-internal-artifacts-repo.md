# Installation service internal Artifacts repo (piece 2)

SAM task 01M9GH4AA9WC9FAMB5YHTE20QC. Design: Library `/engineering/deployments/design-staging-deploys-via-installation-service.md`,
section "2. Each installation gets an internal repo" (approved 2026-12-10). Plan: idea 01M98WWPM916ASM0TM1J09TFS8.

## Problem

Each installation service builds from github.com today (`installer-source-cache.mjs` clones GitHub;
`source-policy.ts` reads `raw.githubusercontent.com`). Piece 2 gives each service its own internal
Cloudflare Artifacts repo `<service-name>-source`, synced from GitHub `main`, and builds from it.
GitHub stays the fallback when there is no usable internal repo; a missing Artifacts permission or
product never fails an install or update.

## Research findings

- **Staging account has Artifacts** (2026-12-10): `GET /accounts/:id/artifacts/namespaces/default/repos`
  with the staging token returned HTTP 200 (21 repos). Missing repo: HTTP 404, error code 10200.
- **Builds need full history.** `resolve-vm-agent-release.sh`, `installer-engine.ts` preflight and
  `installer-source-cache.mjs` all fail closed on a shallow clone (rule 54). A depth-limited import
  would make every internal-repo build fail.
- **Size:** `main` alone packs to ~497 MB / 116k objects (5,530 commits). The "1.5 GB / 238k objects"
  figure counts every branch/ref. Depth 2000 is 476 MB, depth 500 is 366 MB: the old history is cheap,
  the current tree dominates. So the import is **full history of `main` (no depth)**: the only depth
  that keeps builds working, and it fits the 1 GB cap with ~2x headroom. Growth risk tracked below.
- **Artifacts API** (docs fetched 2026-12-10): import `POST repos/:name/import {url, branch, depth}`,
  409 while importing; tokens `POST tokens {repo, scope, ttl}` (60 s..1 y), revoke `DELETE tokens/:id`;
  content `GET repos/:name/commit/:hash`, `GET repos/:name/file?ref=&path=`. Git auth via
  `http.extraHeader: Authorization: Bearer <token>` (never in the URL). Push limits: 64 MiB,
  50,000 objects, protocol v1 receive-pack.
- **Service token:** `CF_API_TOKEN` is the deployment token; `credentials.ts` already requests
  optional Artifacts Read/Write (dropped if the catalog lacks them).
- **Containers:** builder app is `${name}-builder`, DO-scheduled, `max_instances` unset. Sync runs in
  a separate builder DO instance (`source-sync`) and the coordinator never starts a sync while a build
  runs and cancels a running sync before starting a build, so at most one container runs.
- **Self-update** keeps DO classes and bindings, so no new class/binding/migration: the coordinator
  gains an `alarm()` (daily sync), the builder class serves `/sync/*` from a second instance.
- Forward-only and latest-release checks stay on GitHub compare/releases (task says unchanged; piece 4).

## Implementation checklist

- [x] `service/internal-repo.ts`: Artifacts REST client (probe, get, import, commit exists, file read,
      token mint/revoke), unavailable-reason classification, repo name `<INSTALLATION_ID>-source`.
- [x] Coordinator state `internalRepo` (`service/repo-sync.ts`): ensure repo once (idempotent; 404 →
      import, 409 → importing), resumable importing state, probe throttling, record last sync
      (time, commit, error), daily alarm + "Sync now" (`POST /sync`).
- [x] Builder `/sync/start|status|cancel` (`service/builder-sync.ts`) on DO instance `source-sync`:
      mint write token, run sync container, poll, revoke token, record result.
- [x] Sync container script (`service/sync-supervisor.ts`): fetch internal + GitHub main, refuse
      non-fast-forward, split a gap larger than one push into first-parent chunks, fail clearly when
      a single commit exceeds the push limits. Token only via `GIT_CONFIG_*` env scoped to the
      internal remote.
- [x] Builds: builder decides the source at `/start` (internal when the repo is ready; GitHub when
      absent/unavailable/importing); commit missing from a ready internal repo → refused with
      `not-in-internal-repo`, coordinator kicks a sync. Read token minted per launch, revoked on stop.
- [x] `source-policy.ts`: protocol + entrypoint checks against the internal repo when it is the source.
- [x] `installer-source-cache.mjs`: clone from `SAM_SOURCE_REMOTE` with the header via env; supervisor
      removes the token from the environment before the engine runs.
- [x] Service page: internal repo section (present: name, last sync, commit, Sync now; absent:
      "internal repo unavailable: <reason>"), builds-from line.
- [x] Tests (idempotent create, permission fallback, FF sync, non-FF refusal, oversized gap split,
      build source selection, no token in logs/argv).
- [x] Staging smoke: real Artifacts create/import (tiny public repo) + token + ls-remote + delete.
- [x] Docs: installer docs / self-hosting mention of the internal repo.
- [x] Backlog task for 1 GB repo-size growth headroom.

## Acceptance criteria

- [x] Service with Artifacts permission creates `<name>-source` once; repeat calls do not re-import.
- [x] Missing permission/product → page shows "internal repo unavailable: <reason>", builds use GitHub.
- [x] Sync fast-forwards internal `main`, refuses non-FF, splits oversized gaps; page shows time/commit/error.
- [x] Builds clone the approved commit from the internal repo with a short-lived read token; GitHub otherwise.
- [x] No token in logs or the builder's command lines.
- [ ] Installer typecheck/lint/test/build pass; installer staging deploy + smoke pass.

## Notes

- Validator HIGH 1 (staging-smoke unit test call count) fixed: the Artifacts step is mocked there and its call asserted.
- The oversized-gap fallback is split pushes; a single commit over the per-push budget fails `commit-too-large` and needs the owner to delete the repo (re-import). Documented in README and installer guide.
