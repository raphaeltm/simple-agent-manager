# Provider orphan inventory recovery and diagnostics

> **Archived 2026-12-28 (weekly reconciliation):** shipped in #3195 (`6e65aa33280b`, merged
> 2026-12-22, `main` CI green).

## Problem and design

A failed provider inventory read leaves reconciliation without any safe candidates. The current path returns a count and logs an unstructured error without identifying the credential or operation durably. Retry an idempotent transient inventory read once within the existing request and sweep budgets. Continue to fail the sweep for unresolved platform and shared-infrastructure failures; isolate user/project account failures. Preserve all exact ownership and final resource revalidation guards.

Private operational evidence is maintained in SAM and deliberately excluded here.

## Preflight

Business logic and security sensitive change in the API scheduled path. No new external contract, schema, dependencies, cloud resources, or deployment authority. The retry setting uses the existing runtime admin registry (operations.providerOrphanListMaxAttempts, integer 1–2). Reuse existing provider error types, cleanup timeouts, observability persistence, account selection and ownership checks. Billing entity: provider VM; verification creates none. Data flow: scheduled handler → runProviderOrphanReconciliation → platform/account resolution → listVMs → D1 claims → ownership re-read → delete boundary. Each failure produces allowlisted diagnostic context through persistError; no credential/error payloads are serialized.

## Checklist

- [x] Trace existing reconciliation and evidence; preserve uncertainty where history is unavailable.
- [x] Write real-provider regression and platform-failure control; prove red before implementation.
- [x] Add bounded inventory read retry and safe durable failure diagnostics for all operations.
- [x] Cover isolation, timeout/budget, persistence failure, deletion failure and infrastructure controls.
- [x] Run relevant tests, lint, typecheck, build and specialist reviews.
- [x] Deploy through the freer staging service; verify clean run and simulated failure without provisioning.
- [x] Complete review/CI gates, merge and watch main CI.
- [x] Add PR link to the private tracking idea; production verification waits for owner-approved release.

## Acceptance

Transient listing can recover within one bounded retry. Exhausted transient failures retry on a subsequent eligible tick. Platform credential failures still count as sweep errors. Every failure records credential scope/reference, provider, operation, attempt, safe classification/status and recovery action. No unproven resource is deleted. Staging and main CI evidence recorded in PR.

## Implementation validation

119 tests pass across seven orphan suites and the admin settings suite, including actual provider 503 recovery followed by ownership-proven reclamation, retained platform decryption attribution, every failure-operation diagnostic contract, cursor/infrastructure controls, retry disablement and deadline exhaustion during diagnostic persistence. Real admin writes disable replay through the sweep and resetting restores the default; invalid values are rejected. API build/typecheck and scoped ESLint pass. Exact-head full API CI remains the merge gate. Clean runtime deployed to staging and all 11 selected browser smoke tests passed. A temporary staging-only simulated platform inventory 503 produced a stored safe diagnostic and recovered through the real provider replay; the simulation was then removed. The normal-cadence clean sweep passed at 08:40 UTC. Final runtime 07c4641 deployed through the staging2 installation service at 09:54 UTC. Its normal eligible sweep passed at 10:35 UTC with zero platform/account failures and advanced cadence. The setting had no stored override, using default 2. All 11 final browser smoke tests passed after the existing shared hourly login limit reset; test sessions were revoked without changing authentication configuration. No VMs were created.

Local reviews: security finding addressed with selected-row metadata callback; Cloudflare/constitution findings addressed with configurable replay, conditional retry wording and runtime admin setting validation. No ownership guard changes. Sonar reports zero new issues and 0.5% duplication. The unreleased environment variable and its deployment mappings were removed after CI correctly enforced the runtime-settings registry. Cloudflare/config reviewer rechecked this correction with no findings.

The PR records the final merge and main CI outcome. Production verification remains pending an owner-approved installation release; the incident idea stays open until then.
