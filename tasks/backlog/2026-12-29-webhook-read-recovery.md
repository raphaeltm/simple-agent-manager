# Recover GitHub webhook configuration reads

## Problem and evidence
Transient settings/secret read deadlines reject signed GitHub deliveries before intake. Private production evidence: idea 01M6DR8GW83CQQE7XETJPFQQFD, weekly report 2026-12-28 C4. No infrastructure cause has been established; no raw diagnostics are retained here.

## Preflight and trace
Classes: business-logic-change, cross-component-change, security-sensitive-change, public-surface-change.
`handleGitHubWebhook` reads body then secret, verifies HMAC, parses event, persists installation/repository effects, project events, PR mirror, trigger inbox, then schedules trigger processing.
Secret resolution: `resolvePlatformConfig` first resolves OAuth/settings snapshot and integration credentials in parallel (two D1 reads, each 5s bootstrap deadline); legacy config then reads three settings and two credentials in parallel (five D1 reads, configured deadline 5s default, 30s max). Fresh cache hits add zero reads. Cache generation/abandonment recovery can repeat reads, so individual deadlines do not bound the route.
Existing `githubWebhookRecovery` retries only native d1_transient, shares three attempts and a 2s retry-start window by default, lazily resolves two settings after failure (coalesced settings snapshot, at most 5s). It also covers idempotent intake writes; its window does not bound in-flight calls. Deadline wrappers bypass it.
GitHub docs checked 2026-12-29: response required within 10s; failed deliveries are not automatically redelivered. See https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks and https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries.

## Verification depth
Behavioral route tests plus transition table; reuse unchanged delivery-ID uniqueness, PR timestamp fences and config generation fences. No new durable state or competing writer; bounded TLC is unnecessary. Transitions: read fails transiently → retry read only; read unavailable → 503/no intake; valid secret + bad signature → 401/no intake; verified event → existing deduplicated persistence; expired request → stop starting further steps. Late read results must not extend cache freshness.

## Checklist and acceptance
- [ ] Recover one deadline or native transient read within the same request, without loading retry settings on failure.
- [ ] Bound webhook response below GitHub's 10s deadline, stop starting work after expiry, preserve idempotent write recovery.
- [ ] Safe step/category + request correlation in persisted errors; 503/Retry-After for unavailable reads; no raw causes, SQL, values or secrets.
- [ ] Preserve signature refusal, freshness, rotation/invalidation, no duplicate event/PR/intake rows.
- [ ] Signed real-route tests: deadline, transient, persistent, invalid signature; demonstrate intended failures on old code.
- [ ] Inspect session lookup cluster; include only a small directly shared fix, otherwise link a follow-up idea.
- [ ] Count cold/warm/retry round trips in PR; validate local checks and specialist reviews.
- [ ] Installation-service staging verification, visible SAM effect, safe failure path, annotated MP4.
- [ ] Link PR on source idea; leave idea open until shipped; PR records post-release error-list check. Never deploy production.
