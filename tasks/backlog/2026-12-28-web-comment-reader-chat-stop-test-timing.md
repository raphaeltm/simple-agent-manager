# Make comment-reader and chat-stop tests reliable under suite load

Observed while validating Mac guidance PR #3326 at `58dc9913d`; these tests and their production paths are unchanged by that feature.

## Evidence

`pnpm exec turbo run test --concurrency=1` reached 30 successful tasks, then the web suite reported 6,193 passes and two failures:

- `apps/web/tests/unit/pages/comment-reader.test.tsx`: opening a Comments row could not find the expected reply button while the page still showed an empty list.
- `apps/web/tests/unit/pages/workspace/workspace-linked-chat-stop.test.tsx`: stopping a linked chat could not find the session's Stop button yet.

Build, lint/typecheck and browser validation overlapped parts of this run. Both files subsequently passed all 26 tests together in isolation (5.28 seconds). A preceding validation run also saw the unchanged chat-stop test fail under broader suite load. This is evidence of sensitivity to execution order or load, not a proven production defect or root cause.

A subsequent full web run with no concurrent validation jobs passed all 472 files and 6,195 tests in 158.82 seconds. No source or test change was needed between attempts. The other packages also passed separately. The observed load sensitivity remains worth investigating; this note does not claim the cause is established.

## Investigation and acceptance

- [ ] Reproduce with controlled asynchronous boundaries through the real page trigger; distinguish incomplete query/render work from incorrect cached state or shared fixture leakage.
- [ ] Make each test wait for the state needed for its user action, with a discriminating failure control; do not merely extend a timeout or hide a missing control behind a conditional assertion.
- [ ] Verify the reader opens the intended reply/thread and Stop targets the linked agent session.
- [ ] Pass the isolated files and the full web suite under a documented bounded load, without reducing assertions or weakening authorization.

Do not change these unrelated product flows as part of the Mac guidance feature. Keep the parent PR's validation history explicit: all packages passed across split runs after the initial root run failed.
