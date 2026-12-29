# Recover GitHub webhook configuration reads

Implementation and local validation are complete. Installation-service staging, annotated evidence, ready-PR review/CI and merge remain explicit workflow gates in PR #3361. Production release and the post-release error-list check belong to Raphaël; the source idea remains open.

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

- [x] Recover one deadline or native transient read within the same request, without loading retry settings on failure.
- [x] Bound webhook response below GitHub's 10s deadline, stop starting work after expiry, preserve idempotent write recovery.
- [x] Safe step/category + request correlation in persisted errors; 503/Retry-After for unavailable reads; no raw causes, SQL, values or secrets.
- [x] Preserve signature refusal, freshness, rotation/invalidation, no duplicate event/PR/intake rows.
- [x] Signed real-route tests: deadline, transient, persistent, invalid signature; demonstrate intended failures on old code.
- [x] Inspect session lookup cluster; include only a small directly shared fix, otherwise link a follow-up idea.
- [x] Count cold/warm/retry round trips in PR; validate local checks and specialist reviews.
- [ ] Installation-service staging verification, visible SAM effect, safe failure path, annotated MP4.
- [x] Link PR on source idea; leave idea open until shipped; PR records post-release error-list check. Never deploy production.

## Implementation and evidence

`githubWebhookRecovery` starts its registry-backed policy lookup with the first secret read; failures across bootstrap and intake share the configured attempt/window limits. Only secret reads retry plain deadlines. Transient native failures at every existing repeat-safe step exhaust into a sanitized `GitHubWebhookUnavailableError`. The real route bounds the response at 9s and fences body, signature and post-operation continuations. The legacy resolver bypasses a shared flight with a longer deadline, retaining existing generation/freshness checks. Trigger intake reuses the already-verified configuration decision, including the feature-off switch.

`AdminSettingsUnavailableError` preserves only a fixed failure category; `handleAppError` stores safe step/operation/category and the same request ID returned with 503. It retains no raw cause. Existing cache/invalidation tests remain green (independent reviewer: 29 cache/retry tests passed).

Real Workers tests inject transport failures/deadlines under correctly signed HTTP requests and verify durable PR, ProjectData and trigger-inbox outcomes plus redelivery deduplication. Added persistent diagnostic canaries, bad signature after recovery, configured single-attempt, longer existing flight, auto-config/cache-off and late-commit barriers. Initial five-case original-route proof: five intended failures; final original-route/helper proof refreshed before PR.

Session cluster: the existing BetterAuth adapter already retries native transient lookups. Its exhausted cause survives BetterAuth's APIError, but the outer deadline handler excluded it and returned 500. A marker set only at the lookup read boundary lets `read-auth-session.ts` recognize that cause, stop when the shared lookup budget is spent, and emit the existing sanitized AUTH_UNAVAILABLE 503. Real authenticated-route cases cover one failure recovering and persistent failure using exactly two lookups. Persistent baseline reproduced 500, fixed version passes. Refresh-write controls with one/two lookup attempts retain 500 and execute once; writes receive no new retries.

Validation: root lint (22 tasks), typecheck (36 tasks) and build (18 tasks) pass; final API 20,587 passed, zero failed and eight existing skips across 1,295 files; remaining repository suite 37 Turbo tasks pass, including web 6,239/6,239 tests across 472 files. Initial concurrent root runs hit existing 5s test timeouts; isolated acp-client 601/601 and the bounded single-worker remaining-package rerun passed. Targeted auth/config 58/58, final cache/retry 30/30, full-suite followup 70/70, independent security/session 47/47, signed real Workers 40/40. Five intended tests fail with both original route and retry helper restored; fixed 40-case matrix passes. No baseline source swaps overlapped the final runs. Shared-flight fixture now preserves elapsed fake time when dropping timers, avoiding an artificial 10ms clock rewind; 14/14 pass. Sonar reanalysis has zero new issues/hotspots. Local specialist reviews pass; full results and remaining gates are in https://github.com/raphaeltm/simple-agent-manager/pull/3361.

Foreground one-project opened-PR I/O at durable inbox completion: 14 D1 + 1 ProjectData RPC cold, 7 D1 + 1 RPC warm (unchanged normal path); cache-disabled 15 D1 + 1 RPC cold, 14 D1 + 1 RPC thereafter due to policy snapshot. For P projects: 10 + 5P total cold and 3 + 5P warm, before conditional previous-head cleanup. One delivery per request, 9s response ceiling: a serial lane returns about 1/9 = 0.11 outcomes/s, without guaranteed successful-intake throughput. One 5s deadline leaves 4s for recovery/verification/persistence; persistent deadlines accept zero and return 503 by 9s. Native attempts share the existing configurable maximum 5; tests inject 9 failures. No batch cap or retry schedule was added.

CI follow-up: API shard 1 had one unrelated failure when the self-host speech placement positive control exceeded Vitest's default 5s budget. Both speech graph walks now use the existing shared `GRAPH_WALK_TIMEOUT_MS`, matching the analytics and other placement guards; traversal and every assertion remain unchanged. The two cases pass with CI-style coverage thresholds, ESLint passes, and independent test review passes. No application behavior changed. The full ready-PR suite is rerun before merge.

Staging: primary installation has the webhook-secret binding and audit secret; secondary has neither. Primary reserved for 2026-12-29 07:48 UTC with a durable wake. Signed delivery proof, safe failure recording and annotated MP4 remain merge-blocking.

Post-release check: after Raphaël approves the production release, inspect the error list and confirm webhook 500s from settings/secret reads stop appearing. Merging this PR does not deploy production. Source idea remains open until shipped and all its criteria are verified.
