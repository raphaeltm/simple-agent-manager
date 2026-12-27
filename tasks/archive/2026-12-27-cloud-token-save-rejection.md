# Preserve working cloud credentials when a replacement is rejected

## Problem and research

Idea 01MAQQ1MMJB63P59DA48G4Z699: POST /api/credentials logs failed provider validation and overwrites stored tokens. Validation distinguishes HTTP status from checks that could not run, but calls every non-2xx a rejection, including 5xx. Explicit 401/403 refusal can be blocked before any encryption/write; outages, timeouts and throttling must still save. Existing forms display response errors and saved validation warnings. Project save path also needs assessment. No duplicate fix on fetched main or open PRs at research time.

## Preflight

Business logic and security sensitive change. Trace: credential form → credentials route → prepareCloudCredential → real validation HTTP → SQL and composable credential sync. No schema, new UI flow or dependencies. Keep bad stored rows isolated; the guard only examines the submitted candidate.

## Checklist and acceptance

- [x] Real-SQL route regressions: explicit rejection preserves old encrypted row and mirrors, paired successful owner save.
- [x] Timeout, network and 5xx continue to save with validation outcome.
- [x] Enforce narrow rejection before persistence; inspect project save sibling.
- [x] Delete each new guard and prove refusal tests fail while controls pass.
- [x] Assess existing dialog presentation; defer wider UI redesign if needed in original idea.
- [x] Assess limiter KV failure handling; defer if it broadens scope beyond a simple adjacent fix.
- [ ] Quality suite, specialist and completion reviews, staging live proof and annotated MP4.
- [ ] Staging refusal uses disposable credential only; remove it and every test node; working token must create a server at end.
- [ ] CI, CodeRabbit request/wait, merge, main CI, update idea and coordinator.

## References

Rules 28 and 41; original idea retains explicitly deferred acceptance criteria. One PR per bug; merge authorized after /do gates.

## Validation and review evidence

67 targeted tests pass, including 18 real-SQL routes with real encryption and CC sync. The production handleAppError handler returns expected400 refusals and genuine500 infrastructure faults. Removing the refusal guard yields7 failures/11 passing controls; removing the DigitalOcean403 exception yields2 failures/16 passing controls. Each refused save has an accepted-owner control. A malformed stored credential does not cause500. Root lint/build and API typecheck pass; baseline/node branch full API suite passed20,036 tests with8 skipped.

CodeRabbit review required preserving DigitalOcean account-probe403 as a warning because account:read is separate from droplet management;401 still refuses. Official documentation verified at https://docs.digitalocean.com/reference/api/scopes/account/read/ and https://docs.digitalocean.com/reference/api/create-personal-access-token/ . Both findings addressed (production error-handler coverage also added), with local security, Cloudflare, test, constitution and task-completion code reviews PASS after corrections.

Initial staging2 proof at50fe45f7a: real save dialog displayed provider401 rejection as API400; read-only D1 comparison proved all cloud ciphertexts and update timestamps unchanged. Smoke12passed1skipped. Final-head redeploy, repeated proof, annotated MP4, all CI, incremental review, good-token server creation and cleanup remain mandatory release gates tracked in PR3300 and .do-state.md; this archive records the completed implementation, not permission to merge.

## Explicit scope left in original idea

Generic KV limiter failed-write handling remains in idea01MAQQ1MMJB63P59DA48G4Z699: it affects shared middleware beyond the cloud save guard. The original observation was an inference; investigate failed writes directly and test the chosen429/fail-open policy separately. No inbox item created. Existing save dialog already renders errors and saved validation warnings; live refusal proof confirms it works without new UI code.
