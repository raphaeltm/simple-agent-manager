# Retry runtime-assets reads during workspace startup

## Problem and research

A transient control-plane read failure currently aborts workspace startup before the agent starts. `runtime.ts` verifies callback identity, reads assets and rechecks identity before returning secrets. `project_runtime_assets.go` makes one GET; `workspace_provisioning.go` propagates its failure; `workspace-ready-steps.ts` terminalizes workspace errors. Shared fetch also supplies recovery and standalone session assets. Existing git-token retries provide patterns for bounded clients, safe classifications and cancellation.

## Preflight

Classes: business-logic-change, cross-component-change, infra-change, docs-sync-change, security-sensitive-change. Keep auth and response contracts unchanged; no new library. Use SAM-provided branch/checkout and preserve environment config. Standard agent release version gating applies (rule54); staging must use fresh nodes (rule27). Document worst-case timing (rule81) and configurable defaults (rule03).

## Checklist and acceptance

- [x] Failing provisioning regression: transient5xx succeeds, persistent failure terminalizes, 401/403 immediate; bootstrap once and sanitized classification/attempts.
- [x] Configurable retry defaults, environment loading/validation tests and docs.
- [x] GET-only retries with deadline/cancellation and safe errors/telemetry; no response body logging.
- [x] Cancellation during request/backoff, local/parent budgets, redirect and invalid-payload controls.
- [ ] Go and repository checks; local specialist reviews and findings addressed.
- [ ] Fresh staging VM: real task, runtime-assets fetched, agent starts, heartbeat/access, prompt cleanup.
- [ ] CI/CodeRabbit. If runner Health Check403 is sole failure, leave ready with explicit merge hold and report coordinator.
- [ ] Otherwise merge and production normal-operation verification; original idea completed only after production deploy.

## Validation and review

- Regression failed on original one-request implementation; focused tests and scoped race tests now pass. Full Go suite and repository quality suite run separately.
- Local Go/test specialist: PASS, including revised scenario helpers and deterministic post-failure backoff cancellation barrier.
- Local security/config/env/docs specialist: PASS; identity checks untouched, secret-safe failures, defaults extraction byte-identical.
- Local completion validator: local acceptance PASS; staging/CI/release acceptance remains pending.
- Sonar's three initial test cognitive-complexity findings addressed by extracting scenario helpers; scan pending.
- Staging reserved and acquired; zero nodes before binary refresh. Workload-identity sign-in works.
