# Recover transient D1 webhook intake failures

## Problem and preflight

A temporary database failure can reject a GitHub App webhook before durable intake. GitHub does not automatically retry failed deliveries. Preserve acknowledgment only after project-event, pull-request and trigger intake persistence.
Classification: business-logic-change, docs-sync-change, security-sensitive-change. No external API contract change, new dependency or infrastructure.

## Research

- Route: signature/config lookup → installation/repository mutations → project event admission → PR ingestion → trigger inbox INSERT OR IGNORE → background recovery → acknowledgment.
- Shared worker-core d1ErrorCategory walks native causes including Drizzle wrappers. No shared bounded D1 retry exists. PR3030 uses this classifier with a shared request budget; auth-specific adapter wrapper is unsuitable here and remains untouched.
- ProjectData admission uses delivery key plus payload fingerprint. PR snapshots/checks use unique keys and timestamp fences; head history uses conflict-safe writes. Trigger inbox primary key is delivery ID. Repository updates and installation tombstones/upserts converge. Installation user insert needs conflict handling for ambiguous committed writes.
- Multiplier: only failed GitHub webhook steps retry; healthy webhook requests must add no database reads for retry configuration. One request-wide budget prevents multiplying limits across steps.
- Use existing runtime settings, defaults and bounded sequential retry. Retry-start deadline does not cancel in-flight storage work; explicitly document added latency as window plus final step service time rather than promise a hard request deadline.
- Relevant incident lesson: rule72 classifier must be reached through real native driver error; rule62 production route trigger; rule81 budget arithmetic.

## Checklist

- [x] Add lazy, request-shared transient-only recovery and runtime settings with DEFAULT constants.
- [x] Make installation-created user insert conflict-safe; verify every repeated step.
- [x] Real route + SQL tests: recovery at multiple points, exact-once rows, persistent failure classification, nontransient/signature/payload controls, configured limit/deadline.
- [x] Documentation, lint/typecheck/test/build; integration refresh: build19/lint23/typecheck38 tasks passed; focused13 unit/route and14 real Workers route tests passed.
- [x] Independent security, Cloudflare, test, constitution, documentation and implementation-completion reviews passed after normal main integration; original CodeRabbit skip/startup-failure ends best-effort. Fresh current-head CI remains required below.
- [x] Fresh current-head full CI, normal green final staging, real GitHub-originated webhook intake, cleanup and lease release.
- [x] Update incident idea with PR evidence (never complete auto-created incident idea), report coordinator, merge after all required gates and verify any existing authorized automatic production rollout plus bounded read-only webhook observation.

## Acceptance / limits

Successful retry fully persists exactly once before 200. Exhaustion preserves existing failure classification with no duplicates. Nontransient errors never retry. No unconditional delivery guarantee for an outage exceeding the retry budget: those still fail visibly as requested.

## Workflow

Use SAM-provided branch/workspace rather than another worktree. Task record travels with PR because main is branch-protected. Do not commit .do-state.md or runtime .codex config.

## Release continuation — 2026-12-08

The PR Shepherd owns release after the completed implementation handoff. The prior runner-health condition changed after #3014 and a successful normal staging deployment; it does not waive this candidate’s own final staging or actual webhook gate. Original PR, branch and history are preserved. Normal main integration adds no new webhook runtime changes. A real GitHub-originated staging delivery remains unverified; synthetic signed fixtures and idle windows do not satisfy it. Current direction does not authorize a manual production deployment.

### Genuine staging fixture

The existing opt-in CI audit now supports `mode: "github-originated"` in its nonsecret fixture JSON (`marker`, `repository`, positive `repositoryId` and `installationId`). It uses the existing CI-held App key directly, restricts a short-lived installation token to that one verified repository and `issues:write`, creates exactly one fixed marked issue, closes it and confirms closure. It never signs a synthetic webhook or reads hook configuration/the webhook secret. Before use, inventory every staging project sharing the repository for matching enabled triggers. The selected dedicated repository has one project and no GitHub triggers as of the release investigation; recheck before mutation.

A lost create response uses one bounded exact-marker/App-bot ownership reconciliation page and never retries POST. Missing/ambiguous ownership or unconfirmed closure fails visibly. `operation: "inspect"` with the original positive `issueNumber` and ISO `startedAt` uses `issues:read` and observes the same closed issue without recreating or changing it. An inspect fixture may supply one or two `expectedDeliveryIds` already observed in durable intake. Observation then reads one GitHub delivery page and matches those GUIDs with the installation/repository; it never routes through GitHub’s numeric int64 delivery IDs or reads delivery-detail payloads/headers. Without known GUIDs, acceptance stays explicitly pending. Only issue identity and allowlisted GUID/event/action/status are emitted. Maximum create-path work is nine GitHub requests (two minutes fifteen seconds at the unchanged default per-request timeout), with no VM or task provisioning. A missing asynchronous delivery remains explicitly pending. Actual GitHub delivery HTTP 200 must still correlate with the staging durable inbox/audit record; fixture cleanup alone does not satisfy acceptance.

Local CLI regression coverage: twenty-two new cases plus forty-seven existing audit cases pass, including int64 IDs, known-GUID metadata scope and malformed expected-GUID controls. Production refusal, repository scope, token permission scope, App-bot issue ownership and unique cleanup guards each failed their intended controls when temporarily removed/weakened, then passed after restoration. Secret-readback scan and focused lint pass. The original retry loop's two Sonar S9382 minor reports are intentional sequential dependencies: each operation and lazy configuration resolution must complete before retry-budget decisions; independent security review confirms concurrent retries would break the contract. Runtime source remains unchanged.

Real-origin gate verified: CI fixture48185360362 created and confirmed closure of marked issue1. Staging D1 completed the real opened/closed deliveries plus two status changes after one processing attempt. Cloudflare’s actual opened-event invocation at23:22:06UTC records GitHub-Hookshot POST `/api/github/webhook`, GUID `2c91406c-f35e-11f1-9d57-5c9fab068d2a`, HTTP200 and outcome `ok`; the same GUID has intake and finalized recovery logs plus the completed D1 record. Worker version `30c9a6a9-ca8e-448b-9fff-899219fce000` maps to exact deployed `aefd0f3f85d19abf96f657f4bc36f59c3ac7f0df` at100%. Current Worker/deployment sources are unchanged. This positively verifies genuine intake; no zero-error inference or synthetic substitute. The old optional GitHub metadata follow-up confirmed closure but failed before corroboration; the documented int64-ID restriction was independently identified and replaced by GUID-only list matching, without claiming it was the observed failure’s proven cause. Current-head CI and lease release remain pending.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3060 merged on 2026-12-09 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 2 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3060's description and comments, not re-run here.
