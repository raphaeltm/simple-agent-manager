# Classify native D1 RPC stream disconnects as transient

## Problem

A production GitHub webhook delivery returned HTTP 500 on 2026-12-15 after a D1 query failed
with the native driver's RPC response-stream disconnect form (`D1_ERROR:` prefix, a premature
disconnect of the result stream received over RPC). The shared classifier
(`packages/worker-core/src/d1-error-code.ts`) mapped it to `other`, so the bounded webhook
recovery from #3060 (`apps/api/src/services/github-webhook-retry.ts`, `githubWebhookRecovery`)
did not retry it, and GitHub received a 500 for an interruption the same helper retries when it
is spelled `Network connection lost.`

## Research Findings

- Runtime path: `handleGitHubWebhook` wraps each idempotent intake step in
  `githubWebhookRecovery(env)`; the helper retries only `d1ErrorCategory(error) === 'd1_transient'`
  within `operations.githubWebhookD1Attempts` / `operations.githubWebhookD1RetryWindowMs`.
- Production telemetry for the incident: `causeCode: D1_ERROR`, `d1Category: other`, path
  `/api/github/webhook`, status 500. The disconnect text is absent from both message tables.
- The failure is a transport interruption with the same recovery semantics as
  `Network connection lost.` (outcome unknown; the write may have committed). Every retrying
  consumer already handles that ambiguity for `D1_NETWORK`.
- Shared-classifier consumers (rule 67 inventory):
  | Consumer | Action on `d1_transient` | Effect of the new case |
  | --- | --- | --- |
  | `github-webhook-retry.ts` | retry idempotent intake step within shared budget | intended fix |
  | `task-submit-authorization.ts` | retry read-only capability check, then 503 | correct: transient read failure becomes retry/503 instead of 500 |
  | `session-lookup-recovery.ts` | retry read-only session lookup within budget | correct, same reasoning |
  | `admin-settings-cache.ts` | records category on `AdminSettingsUnavailableError` | classification only; consumed by webhook retry |
  | `app-error-handler.ts`, `worker-core/logger.ts` | telemetry `d1Category` / `causeCode` | telemetry now reads `d1_transient` / `D1_NETWORK` |
- Native-only: `nativeD1Category` still requires a D1/SQLite code or prefix, and Drizzle's
  `Failed query:` wrapper is still skipped, so SQL or parameter text cannot spoof the category.

## Implementation Checklist

- [x] Add the RPC stream-disconnect message to `D1_MESSAGE_CODES` (`D1_NETWORK`) and the transient pattern
- [x] Unit tests: native form is transient; un-prefixed, `Failed query:` parameter-spoofed and mid-message forms are not
- [x] Webhook route regression: disconnect then success (pre-commit and post-commit) ingests exactly once and returns 200
- [x] Webhook route: persistent disconnect exhausts the shared budget, 500, no duplicates
- [x] Negative controls: unrelated error, constraint, auth error, spoofed parameters not retried
- [x] Prove the route regression fails without the fix
- [x] Run affected consumer suites (task submit auth, session lookup, admin settings, app error observability)
- [x] Staging deploy + live webhook verification; production read-only check (production check after merge)

## Acceptance Criteria

- Native RPC stream disconnect followed by success acknowledges 200 only after exactly-once durable intake, including an ambiguously committed write.
- Persistent disconnects exhaust the shared configurable budget, stay visible (500 + `d1_transient`) and create no duplicates.
- Unrelated errors, constraints, auth failures and spoofed SQL/parameter text are not retried.

## Implementation Notes

- Pre-fix run (old worker-core dist): exactly the four new webhook recovery tests failed (three
  disconnect-then-success cases and budget exhaustion); all five negative controls passed.
- Consumer proof: with the classifier change reverted, the task-submit RPC-disconnect case and
  the three session-lookup shared-budget cases failed; with it restored all pass.
- No public docs reference the transient vocabulary; nothing else to sync.

## Staging Verification (2026-12-15)

- Deployed ca3183db to staging2 through the installation service (job completed 10:10:19 UTC).
- Smoke: 12 passed, 1 skipped.
- Live: health 200; webhook POST without a signature returns 401. Any signed request returns 500
  "GitHub webhook secret is not configured", because staging2 has no webhook secret. That code path
  is unchanged by this PR, and the same bad-signature probe on primary staging returns 401. Filed as
  `tasks/backlog/2026-12-15-staging2-github-webhook-secret-missing.md`.
- A native D1 RPC stream disconnect cannot be induced on a live installation. The route-level
  Workers-pool regression (real route, real D1 binding, injected native error) is the feature proof;
  production gets a bounded read-only check of real deliveries after merge.
