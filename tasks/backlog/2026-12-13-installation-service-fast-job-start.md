# Installation service: answer /update and /deploy at once, start the job in the background

## Problem

On 2026-12-13 about 23:49Z, on the staging 2 installation service (code 472c847), **Check for an
update** passed, then **Approve and deploy this version** (`POST /update`) showed the browser's
"ERR_CONNECTION_CLOSED / site can't be reached" page. The job had been accepted and started:
reloading showed "Installation in progress", started 23:49. Reported by the parent chat of task
01M9EDM2BDMJGBGPHPS9NXJTKK.

`POST /update` and `POST /deploy` do all their work before answering
(`apps/installer/src/service/jobs.ts` `startJob()`): `checkSource()` re-verifies the source
(several GitHub/Artifacts reads), then `requestJob()` -> `maintenanceReconcile()` ->
builder `/start`, which verifies the source again (`builder.ts`) and launches the container, then
`/status`. Which of these took long enough to drop the connection is not known: the service had no
logs. PR #3124 turns Workers Logs on and logs every failed source read, so the next occurrence
shows whether GitHub reads or the container start took the time.

## Intended behaviour

- `/update` and `/deploy` check the approval (hash, expiry, source mode) and record the request,
  then answer with the redirect immediately.
- Verification and the builder start run after the response (the coordinator's serialized queue,
  `state.waitUntil`, or the reconcile path on the next page view, with an alarm as backstop).
- A refused or failed background start is recorded on the request and shown on the page with its
  reason (`readFailureSentence()` for a source that could not be checked; "does not support this
  installer protocol" / "not newer" for a refusal). Today a builder `/start` refusal throws in
  `maintenanceReconcile()`, which turns every page view into "Unable to complete this request".
- Keep the existing invariants: one job per approval, a crash-persisted approval is reconciled
  rather than started twice, cancellation before start never starts paid compute, and the update
  source is revalidated before it is built (the builder's verification remains authoritative).

## Acceptance criteria

- [ ] `/update` and `/deploy` answer within a second with GitHub and the builder stubbed slow
- [ ] A background start that the builder refuses shows its reason on the page; no 500s
- [ ] A transient source failure retries on the next reconcile and says so
- [ ] Existing job-state tests in `tests/maintenance-jobs.test.ts` keep their state and recovery
      assertions (reconciliation against the durably approved job, no second job); response-status
      assertions change to match the immediate redirect
- [ ] Measured on a staging installation service: the response time of `/update`, and where the
      time went, from the service's Workers Logs
