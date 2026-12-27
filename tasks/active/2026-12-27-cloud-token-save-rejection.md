# Preserve working cloud credentials when a replacement is rejected

## Problem and research
Idea 01MAQQ1MMJB63P59DA48G4Z699: POST /api/credentials logs failed provider validation and overwrites stored tokens. Validation distinguishes HTTP status from checks that could not run, but calls every non-2xx a rejection, including 5xx. Explicit 401/403 refusal can be blocked before any encryption/write; outages, timeouts and throttling must still save. Existing forms display response errors and saved validation warnings. Project save path also needs assessment. No duplicate fix on fetched main or open PRs at research time.

## Preflight
Business logic and security sensitive change. Trace: credential form → credentials route → prepareCloudCredential → real validation HTTP → SQL and composable credential sync. No schema, new UI flow or dependencies. Keep bad stored rows isolated; the guard only examines the submitted candidate.

## Checklist and acceptance
- [ ] Real-SQL route regressions: explicit rejection preserves old encrypted row and mirrors, paired successful owner save.
- [ ] Timeout, network and 5xx continue to save with validation outcome.
- [ ] Enforce narrow rejection before persistence; inspect project save sibling.
- [ ] Delete each new guard and prove refusal tests fail while controls pass.
- [ ] Assess existing dialog presentation; defer wider UI redesign if needed in original idea.
- [ ] Assess limiter KV failure handling; defer if it broadens scope beyond a simple adjacent fix.
- [ ] Quality suite, specialist and completion reviews, staging live proof and annotated MP4.
- [ ] Staging refusal uses disposable credential only; remove it and every test node; working token must create a server at end.
- [ ] CI, CodeRabbit request/wait, merge, main CI, update idea and coordinator.

## References
Rules 28 and 41; original idea retains explicitly deferred acceptance criteria. One PR per bug; merge authorized after /do gates.
