# Installation service owner page: fast, organised, SAM Glass

SAM task 01MA3958041BRWPDJNXTH29FQV (parent 01M9R5S2AD655MDN47RRP0EBKX). Idea 01MA38RTY7S2E3ZNSBZXYRF9YW.

## Problem

Raphaël, 2026-12-18: the owner page of the installation service (`sam-maintenance-*.workers.dev`)
is painfully slow, is one massive page, is swamped by account data (agent calls, staging-mode
history, internal repo, job logs, stage lists), and its controls do not match SAM's style.

Measured on staging 2's service (2026-12-17, Workers observability): page GET p50 0.4 s, max
28.8 s; builder `/status` p50 5.0 s; `/update-preview` p50 12 s; `/update` 22 s.

## Research findings

1. `maintenanceDeploymentPanel` (`apps/installer/src/service/panel.ts`) awaits
   `maintenanceReconcile` → builder `/status` → `InstallationBuilder.reconcile`/`observe`, which
   fetches the busy container with `AbortSignal.timeout(5000)`. It also awaits
   `refreshInternalRepo` (Artifacts probe + sync builder status).
2. `MaintenanceCoordinator.fetch` and `alarm` chain every request through `this.queue`
   (`coordinator.ts`); page auto-reloads (every 15 s), agent polling and alarms stack behind one
   slow call. The builder DO is serialised the same way (`InstallationBuilder.serialized`), so even
   a stored-state read waits behind its alarm's 5 s observe.
3. Page views are also a reconcile trigger with side effects: `maintenanceReconcile` accepts a
   requested job, records `lastSuccessfulCommit` and runs the self-update; `refreshInternalRepo`
   reconciles a running sync. The builder's own alarm already polls the container every
   `BUILDER_POLL_SECONDS` (15 s), so its stored job is fresh without a live probe.
4. Agent `GET /api/agent/jobs/{id}` (`agent-api.ts jobStatus`) also live-reconciles (5 s each).
5. The page is one `page()` string; `html.ts page()` rewrites classes to brand buttons; the brand
   shell and CSP script hashes come from `scripts/build-scene.mjs` (client script must stay one
   template literal in `client-script.ts`). CSP has no `connect-src`.
6. Unbounded-looking lists: agent calls (20 shown of up to 200 stored, long rows), staging log
   (20), deploy queue (all), job log tail (40 lines × 400 chars), stage list (13).
7. Files over the size limit: `repo-sync.ts` 552 lines (split its page rendering out).
8. Docs describing the page: `apps/www/src/content/docs/docs/guides/installer.mdx`.

## Design

- Read path: `GET /`, `GET /sections/<name>` and `/health` bypass the coordinator queue. They
  read storage only (manifest without persisting, owner session, repo record, audit, queue, trust,
  staging mode) plus the builder's stored job through a new unserialised builder `GET /job`
  (fallback to `/status` on 404 during a rollout). No live probe, no writes except arming the
  alarm. Safety: the queue serialises read-modify-write sequences; a read-only handler cannot
  break another handler's atomicity, it can only observe committed values.
- Alarm does the live work: a job watch reconciles the requested job from the builder's stored
  state every `JOB_WATCH_SECONDS` (default 30) while a job is unsettled (accept, record success,
  self-update); the internal repo routine runs when due (`repoAlarmAt`). `requestJob` arms the
  watch; a page view arms it if a job looks unsettled.
- Agent job-status reconciles from stored builder state (still queued, now fast).
- UI: header slab (domain, status chip, tabs Overview · Source · Agents · Settings), glass panes,
  sections loaded asynchronously as HTML fragments (`/sections/<name>` with `X-SAM-Section: 1`;
  without the header the same URL renders a full page, the no-JS fallback). Only the visible
  section refreshes, without a page reload, paused while editing or when the tab is hidden.
  Long lists bounded: recent calls show 8 with the rest collapsed, queue shows 5 + count, staging
  log collapsed, log tail collapsed.

## Implementation checklist

- [x] Builder: `observedAt` on each successful container report; unserialised `GET /job`
- [x] jobs.ts: `builderSnapshot` + `maintenanceReconcile(..., { live })`
- [x] job-watch.ts: alarm composition (job watch + repo when due), `armJobWatch`
- [x] Coordinator: unqueued read path for `GET /`, `/sections/*`, `/health`; alarm via job-watch
- [x] requestJob arms the job watch; agent job-status uses stored state
- [x] Split repo page rendering out of repo-sync.ts
- [x] New owner page: shell + sections (overview, source, agents, settings), bounded lists
- [x] Client script: tabs, async section loading, refresh of the visible section, details state
- [x] CSP: `connect-src 'self'`; escaping kept for all account/GitHub data
- [x] CSS: SAM Glass panes, wells, raised controls, tabs, chips; mobile 375 px
- [x] Tests: unit/integration updated to drive the alarm; latency test (page GET while a build's
      container status hangs); queue-bypass test; fragment and no-JS fallback tests
- [x] Browser audit: stress data (hundreds of agent calls, long names/messages, failed/running
      jobs, replaced history, repo filling/failed/rewritten, staging on/off), 375/1280, both themes
- [x] Docs: installer.mdx page description
- [x] Before/after screenshots to the Library

## Acceptance criteria

- [x] A page GET returns without waiting on the container or a queued mutation (test)
- [x] Job success, self-update and repo sync still happen with nobody viewing the page (alarm tests)
- [x] Owner-only security unchanged: session cookie, agents never reach owner routes, strict CSP
      with hash-pinned scripts only, all account/GitHub text escaped (tests)
- [x] `/health`, agent API and self-update unchanged in contract (existing tests green)
- [x] Browser audit passes at 375 and 1280 px with stress data, no overflow
- [ ] Live: after a release, one owner update on staging 2's service, then page timings measured (post-merge: see Deferred)

## References

- `.claude/rules/17`, `18`, `56`, `62`; `sam-glass` skill; `docs/guides/sam-glass-design-system.md`

## Implementation notes

- Coordinator ordering proof: `apps/installer/README.md` "Owner page" and the header of
  `src/service/owner-page.ts`. Discrimination: reverting the queue bypass, the unserialised
  builder `/job`, agent stored-state status, the alarm job watch, repo-routine gating, sync
  follow-up scheduling and the alarm's `repoAlarmAt` re-read each reddened its test in
  `tests/owner-page.test.ts`; removing the mobile full-width rule reddened the browser audit.
- Worst case (rule 81): a sync started by the owner, an agent or a build is polled every
  `SYNC_POLL_MS` (2 min) by the alarm until it ends (its own deadline, `SOURCE_SYNC_MAX_SECONDS`,
  default 15 min). A requested job is checked every `JOB_WATCH_SECONDS` (30 s) until settled,
  backing off to 1 h on consecutive failures. A deploy-deferred sync retries at 30 min.
- Reviews: task-completion-validator WARN (bookkeeping, fixed), security-auditor PASS (2 LOW
  fixed), cloudflare-specialist 1 HIGH + mediums fixed, re-check PASS; ui-ux-specialist 1 HIGH +
  mediums fixed, one regression found on re-check and fixed; constitution-validator 2 LOW fixed
  or carried over.

## Deferred

- Live verification on a real service needs a SAM release containing the merge and one owner
  update on staging 2's service (`sam-maintenance-f527641966b5e77c`), by Raphaël. Requested in
  his inbox after merge; page and `/sections/overview` timings then measured from Workers
  observability and reported to the parent task.
- Not built: a confirmation for "Clear the deploy queue" (an unchanged existing control).
