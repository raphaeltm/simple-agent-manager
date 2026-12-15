# Investigate request-context integration test returning `missing attempt` under a full run

## Evidence

While validating PR #3069 on 2026-12-08, the root `pnpm test` run completed
40/41 tasks. API collected 19,015 tests: 19,006 passed, 8 skipped, and one failed:
`apps/api/tests/integration/project-data-ensure-request-context.test.ts`,
“creates and persists a session after another request abandons its first ensure”.
Wrangler's response JSON parser received plain text `missing attempt`.
The run started at15:07:59UTC; API duration661.83s. The same test rerun alone
passed without source/test changes. The deployment teardown suites passed.

## Investigation

- Reproduce with the real local workerd fixture during broad native test load.
- Identify which abandon/release/create request returns the diagnostic, preserving
  response status/body in assertions so future failures name the real boundary.
- Verify request/isolate lifetime behavior before changing fixture state or timing.
- Keep the production initialization contract and independent fixture deadline intact.

## Acceptance

The test remains discriminating for abandoned initialization, and repeated broad
runs do not lose the attempt or parse a diagnostic as JSON. Record the cause and
an appropriate regression. Do not mask the failure by increasing timeouts.

## Resolution — PR #3141

Controlled input rebuild between abandon/release changed the devserver generation
and reproduced abandon200 then release404 `missing attempt`: `unstable_dev` watches
inputs and can replace the isolate holding this fixture's attempt map. The original
run did not log the exact input writer, so that part remains unattributed.

Use Wrangler's supported `createTestHarness` (watching and persistence explicitly
disabled), preserving separate real workerd requests and the independent1s fixture
deadline. Every request now checks status/body before JSON parsing.

The changed integration case passed30/30 fresh runtimes under concurrent full
NodeLifecycle suite load. A mutation that memoizes initialization before awaiting
its completion made the same case fail (`ensureCalls:1`, expected2); restoration
passed. Task-completion review passed for this item's implementation/verification
before archive. PR CI/merge and main/deployment remain tracked workflow gates.
