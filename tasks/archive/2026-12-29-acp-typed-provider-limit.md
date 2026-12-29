# Classify typed ACP quota rejections

## Problem and scope

Typed Claude ACP quota errors currently fail a task instead of entering the existing provider-limit wait. Change only this classification gap; preserve credential generations, bounded waits, sleep and continuation policy. Other provider-limit idea gaps remain out of scope.

## Research and preflight

- Classes: business-logic-change, cross-component-change. Official adapter source: npm `@agentclientprotocol/claude-agent-acp@0.119.0`, `dist/quota-status.js` (`isQuotaExceeded`, `exceededError`, `exceededReset`) and `dist/v1/acp-agent.js` (`turnFailureErrorForClient`). It emits -32003 for rate_limit plus a rejected window; data has poolId/meterId when known, RFC3339 resetsAt when known, errorKind and rateLimit. Message can be a raw provider detail or `Quota exceeded`; classification must not depend on that wording.
- Private health report C3 and narrowly filtered production warning evidence confirm -32003, errorKind rate_limit, top-level RFC3339 resetsAt and rateLimit.status rejected. Historical binary identity remains unproven. No raw production content is included here; fixtures are synthetic.
- Trace: ACP session/prompt response → SessionHost promptProviderLimit → completion → server_task_callbacks.go → authenticated tasks/callback.ts → provider-limit-callback.ts → parkTaskForProviderLimit → scheduled continuation. Current modern callbacks deliberately skip generic inference; fix belongs in the agent classifier.
- Callers: SessionHost uses classification to suppress immediate retries and retain reset; ClassifyPromptError chooses safe diagnostic; server task completion emits the safe callback. All should agree on quota vs overload. Shared SessionHost reaches rented VMs and standalone agents; no new runtime-specific behavior.
- Open PRs #3340, #3348, #3354 touch nearby host/credential code, not classifier. #3351 touches the existing provider-limit host fixture. Recheck main/overlap before pushes.
- Verification depth 1: a local classification decision feeding unchanged atomic parking/scheduling operations. No new state, writer, or interleaving; existing generation/wait tests remain the contract. No TLC needed.
- Protocol error codes are constants, not runtime settings. No dependencies or settings added. Public troubleshooting docs already describe this intended behavior; no public contract change.

## Implementation checklist

- [x] Add synthetic typed quota fixtures (generic and detail messages) to the existing Go → Worker bridge.
- [x] Add controls for no-reset overload, auth, SAM budgets, unrelated codes, tool output and nested metadata.
- [x] Prove new host/callback cases fail on old classifier, then apply narrow code/evidence changes.
- [x] Exercise actual produced callbacks through Worker parking, canonical sleep and scheduled reset continuation.
- [x] Run lint/typecheck/test/build and specialist reviews; resolve findings. Execution limitations and isolated reruns are recorded below.
- [x] Open and subscribe PR; link it on the idea without completing the idea.

## Release workflow gates

Implementation is complete. These remaining `/do` gates are tracked in the PR and local workflow state; archiving the implementation record does not claim live or release acceptance.

- [ ] Deploy through installation service; fresh VM, short-reset controlled adapter stand-in, notice and continuation, cleanup, annotated Library MP4. State simulation plainly in PR.
- [ ] Finish current-head CI and reviews, merge and monitor main CI.
- [ ] After the fix ships, narrow only this gap on the still-open idea. Production release requires Raphaël's approval.

## Acceptance criteria

- Typed -32003 rate_limit with future reset reaches existing parking with that reset and resumes once.
- Rate limits without reset or plan evidence remain transient; auth, SAM budget and untrusted copied/nested/tool phrases never become provider limits.
- Credential generation and repeated-wait fences remain unchanged and tested.
- New positive host tests fail with old code; API tests consume produced callback bytes and prove reset continuation.
- Staging proof uses shipped new agent on fresh VM; no real quota is exhausted and test resources are deleted.
- PR records post-release production check: no new failed tasks with -32003 rate_limit and a reset. Merge does not deploy production; only Raphaël approves releases.

## Validation

Baseline lint (22 tasks), typecheck (36 tasks), build (18 tasks) passed. Two new typed positive host/callback cases fail on old code with agent_prompt_failed and no reset; pass with the fix. All 12 typed host controls pass. Final Go→API bridge passes 64 lifecycle and 15 real workerd tests, including both new typed envelopes, exact persisted reset, grace/jitter bounds, no pre-reset continuation and canonical recovery.

Initial broad pnpm test hit unrelated 5s installer timeouts under load; isolated rerun passed all 129 tests in four files. Bounded root suite passed 38/39 tasks; API had 20,582 passing tests and three 5s timeouts in unrelated credential/machine-update tests. Both affected files pass in isolation (79 tests). All API shards and Workers shards pass in CI. Full ACP race suite passes (128.319s); full server race suite passes (596.523s) with inherited CODEX_HOME removed. The previous server run failed six snapshot tests because they read this live session's external Codex state; those six also pass in isolation (2.999s). No unrelated test-harness change is included.

PR: https://github.com/raphaeltm/simple-agent-manager/pull/3360 (ready). Local Go/test review PASS; Cloudflare/constitution and completion reviewers' reset assertion gap is addressed. Codex found no issues and CodeRabbit approved implementation commit 498902011 with no actionable findings. CI 52466621653 passed all test/integration/lint/build/security-scan steps; only the required staging MP4 guard and aggregate gate remain blocked. Staging2 is reserved for 07:36:51 UTC; its durable wake is registered. No live staging, cleanup, MP4, merge or production-release success is claimed here; the PR is the current evidence record for those gates.
