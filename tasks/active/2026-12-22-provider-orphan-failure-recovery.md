# Provider orphan inventory recovery and diagnostics

## Problem and design

A failed provider inventory read leaves reconciliation without any safe candidates. The current path returns a count and logs an unstructured error without identifying the credential or operation durably. Retry an idempotent transient inventory read once within the existing request and sweep budgets. Continue to fail the sweep for unresolved platform and shared-infrastructure failures; isolate user/project account failures. Preserve all exact ownership and final resource revalidation guards.

Private operational evidence is maintained in SAM and deliberately excluded here.

## Preflight

Business logic and security sensitive change in the API scheduled path. No new external contract, schema, dependencies, cloud resources, or deployment authority. The optional plain setting is forwarded through existing deployment configuration. Reuse existing provider error types, cleanup timeouts, observability persistence, account selection and ownership checks. Billing entity: provider VM; verification creates none. Data flow: scheduled handler → runProviderOrphanReconciliation → platform/account resolution → listVMs → D1 claims → ownership re-read → delete boundary. Each failure produces allowlisted diagnostic context through persistError; no credential/error payloads are serialized.

## Checklist

- [x] Trace existing reconciliation and evidence; preserve uncertainty where history is unavailable.
- [x] Write real-provider regression and platform-failure control; prove red before implementation.
- [x] Add bounded inventory read retry and safe durable failure diagnostics for all operations.
- [x] Cover isolation, timeout/budget, persistence failure, deletion failure and infrastructure controls.
- [x] Run relevant tests, lint, typecheck, build and specialist reviews.
- [ ] Deploy through the freer staging service; verify clean run and simulated failure without provisioning.
- [ ] Complete review/CI gates, merge and watch main CI.
- [x] Add PR link to the private tracking idea; production verification waits for owner-approved release.

## Acceptance

Transient listing can recover within one bounded retry. Exhausted transient failures retry on a subsequent eligible tick. Platform credential failures still count as sweep errors. Every failure records credential scope/reference, provider, operation, attempt, safe classification/status and recovery action. No unproven resource is deleted. Staging and main CI evidence recorded in PR.

## Implementation validation

112 tests pass across all seven orphan suites, including actual provider 503 recovery followed by ownership-proven reclamation, retained platform decryption attribution, every failure-operation diagnostic contract, cursor/infrastructure controls, retry disablement and deadline exhaustion during diagnostic persistence. Five existing configuration-default tests cover the new setting through its real resolver. API build/typecheck and scoped ESLint pass. Exact-head full API CI remains the merge gate. Clean runtime deployed to staging and all 11 selected browser smoke tests passed. A temporary staging-only simulated platform inventory 503 produced a stored safe diagnostic and recovered through the real provider replay; the simulation was then removed. Final normal-cadence clean sweep remains pending. No VMs were created.

Local reviews: security finding addressed with selected-row metadata callback; Cloudflare/constitution findings addressed with configurable replay, conditional retry wording and omitted-default registration/proof. No ownership guard changes. Sonar reports zero new issues and 0.5% duplication. Existing environment-forwarding and extracted installer-manifest tests verify the new plain setting stays aligned; three focused deployment checks pass.
