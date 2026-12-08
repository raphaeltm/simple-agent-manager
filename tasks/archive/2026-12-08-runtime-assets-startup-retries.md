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
- [x] Go and repository checks; local specialist reviews and findings addressed.
- [x] Fresh staging VM: real task, runtime-assets fetched, agent starts, heartbeat/access, prompt cleanup.
- [x] CI/CodeRabbit. If runner Health Check403 is sole failure, leave ready with explicit merge hold and report coordinator.
- [ ] Otherwise merge and production normal-operation verification; original idea completed only after production deploy.

## Validation and review

- Regression failed on original one-request implementation; focused tests and scoped race tests now pass. Full Go suite and repository lint/typecheck/test/build all passed.
- Local Go/test specialist: PASS, including revised scenario helpers and deterministic post-failure backoff cancellation barrier.
- Local security/config/env/docs specialist: PASS; identity checks untouched, secret-safe failures, defaults extraction byte-identical.
- Local completion validator: local acceptance PASS; staging/CI/release acceptance remains pending.
- Sonar's initial test cognitive-complexity findings addressed by extracting scenario helpers; final scan reports zero new issues.
- Staging reserved and acquired; zero nodes before binary refresh. Workload-identity sign-in works.

## Final implementation validation

- Full ready-PR CI passed: https://github.com/raphaeltm/simple-agent-manager/actions/runs/48014875630.
- Staging deployment and all smoke tests passed, including runner Health Check: https://github.com/raphaeltm/simple-agent-manager/actions/runs/48014549942. Conditional 403 hold does not apply.
- Fresh VM downloaded release `1c9eef76bb0b0fe56ecee3775d27842c52ae2264`, matching the release resolver (later test-only changes are excluded). Heartbeat healthy. Real task started at 08:22:09 UTC and completed at 08:22:46 UTC with persisted `STARTUP_OK`; exactly one workspace and one agent session observed. Required runtime-assets fetch precedes the successful bootstrap.
- Hetzner capacity rejected placement before allocation in three regions. Those queued tests were cancelled. GCP verification used an existing active compute-pool offering and unchanged platform defaults; no resourceRequirements set. One VM allocated, then promptly deleted; deletion confirmed and normal/stranded node inventories empty.
- Local completion re-audit: PASS, no critical/high findings. CodeRabbit skipped bot-authored review; trusted request workflow failed before jobs; no re-trigger loop. Codex GitHub review completed with zero findings.
- Implementation archived per /do; production deployment and observation remain pending release work tracked by the SAM task and PR. The idea remains incomplete until production deployment.
