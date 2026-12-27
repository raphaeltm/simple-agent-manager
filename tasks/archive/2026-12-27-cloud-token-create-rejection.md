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
- [x] Quality checks, specialist reviews, task completion code validation.
- [ ] Staging annotated MP4, remove old stuck cache-check-a and test resources, verify good token creates a server.
- [ ] CI, CodeRabbit request/wait, merge, main CI, idea update and coordinator report.

## References
Rules 28,41,62,67,72,75. Stuck staging node 01MAT1H5KJZPBKJT97H7YEKF3Z. Never overwrite repaired staging token. Parent authorizes merge only after /do gates.

## Local evidence
Real SQLite and actual Hetzner adapter: 9 new tests plus 30 existing rethrow tests pass. Surgical mutations: removal of create-only guard fails recovery case (7 controls passed); removal of auth recognition fails 3 refusal cases (5 controls passed); removal of 403 category guard fails conflicting invalid_input case (8 controls passed). Security/Cloudflare reviews PASS; test-engineer finding addressed; constitution and task-completion code review PASS. Root lint, typecheck and build passed. Full test first attempt: unrelated installer sync timeout (852 passed, one timed out); bounded-concurrency retry in progress. Remaining runtime/release gates are tracked in PR #3298 and local .do-state.md; no merge before they pass.

## Handoff state before final live verification
The code/test task passed specialist completion validation and is archived per /do Phase 4. Runtime and release gates remain tracked in PR #3298 and local `.do-state.md`; archive is not a claim that the PR merged. The separate save fix is PR #3300. Its final standard staging smoke passed 12 tests / 1 skipped at 05:02 UTC.

The old `cache-check-a` case does not match the idea’s claimed evidence: its first persisted error was a tunnel-incarnation failure, its create had already settled, and there is no recorded first-create 401 proof. Owner DELETE now returns 409 `teardown_credential_generation_changed`; provider absence remains unproven. The parent agent explicitly instructed leaving it rather than submitting an unsupported manual absence attestation. This cleanup needs provider inventory evidence or a human-confirmed step; the new narrow create fix must not retroactively grant proof to it.

Raphaël manually inserted one temporary offering candidate for the disposable staging2 credential; a read-only query confirmed exact linkage. Final proof will use normal POST /nodes and owner DELETE, then remove the disposable credential through the app and confirm the candidate cascades away. No agent D1 write path is used. Working primary staging Hetzner token already created a real server; normal DELETE returned 200 and the node is absent.
