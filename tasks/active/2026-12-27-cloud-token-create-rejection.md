# Refused cloud-token creates fail promptly and remain deletable

## Problem and research
Idea 01MAT24824Y14YQWJ4Q0T13BFQ: direct Hetzner creates returning 401/403 auth errors become uncertain durable allocations. `provisionNode` catches create and recovery failures together; only an actual create rejection can prove absence. `recordRejectedAllocationAbsence` already records the exact incarnation and placement proof consumed by strict deletion. Hetzner create only sends POST /servers; recover uses inventory/get. No duplicate fix on fetched main or open PRs at research time.

## Preflight
Business logic, external API and security sensitive change. Trace: POST nodes → NodeLifecycle provisioning → provisionNode → HetznerProvider.createVM → POST /servers → rejection proof → error node → strict deletion. Official Hetzner Cloud API documents 401 unauthorized and 403 forbidden as rejected requests. No schema, new components or configuration. Only provably refused creates gain absence proof. Unknown transport/5xx and recovery auth failures remain uncertain.

## Checklist and acceptance
- [x] Regression through real Hetzner HTTP producer and SQL; create auth rejection immediately records error and termination proof.
- [x] Recovery 401/403 and unknown create outcomes never establish absence; successful owner create still works.
- [x] Add narrow create-only classification and actionable reconnect message.
- [x] Prove guards discriminating by surgical removal.
- [x] Verify owner deletion without working provider credential and refusal controls.
- [ ] Quality checks, specialist reviews, task completion validation.
- [ ] Staging annotated MP4, remove old stuck cache-check-a and test resources, verify good token creates a server.
- [ ] CI, CodeRabbit request/wait, merge, main CI, idea update and coordinator report.

## References
Rules 28,41,62,67,72,75. Stuck staging node 01MAT1H5KJZPBKJT97H7YEKF3Z. Never overwrite repaired staging token. Parent authorizes merge only after /do gates.

## Local evidence
Real SQLite and actual Hetzner adapter: 9 new tests plus 30 existing rethrow tests pass. Surgical mutations: removal of create-only guard fails recovery case (7 controls passed); removal of auth recognition fails 3 refusal cases (5 controls passed); removal of 403 category guard fails conflicting invalid_input case (8 controls passed). Security/Cloudflare reviews PASS; test-engineer finding addressed; constitution and task-completion code review PASS. Root lint, typecheck and build passed. Full test first attempt: unrelated installer sync timeout (852 passed, one timed out); bounded-concurrency retry in progress. Remaining runtime/release gates are tracked in PR #3298 and local .do-state.md; no merge before they pass.
