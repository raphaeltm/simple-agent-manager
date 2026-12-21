# Diagnose staging auth read failures and preserve their sanitized cause

## Problem

Primary staging intermittently returns HTTP503 AUTH_UNAVAILABLE from authenticated routes and occasionally HTTP500 from /api/auth/list-accounts. readAuthSession/withAuthReadDeadline conceals whether the original failure was IoTimeoutError, AdminSettingsUnavailableError, login configuration resolution/decryption, or another exception. A clean direct D1 query cannot distinguish these paths. Preserve safe classifications and stage/attempt duration without session tokens, secrets, SQL parameters, cookies, or account identity.

## Evidence

- L9/L10 PR2830 exact20a155 normal primary deployment44220668713 and smoke tests succeeded2026-11-18. Security/provider refusal/session-IP/hybridUI checks passed02:29; separate primary regression02:30:50–02:31:11 observed /api/auth/list-accounts500 plus console error.
- Bounded Worker tail02:37:08–02:37:59 confirmed deliberate503/outcome=ok/no exceptions from credentials, project overview/inbox, projects, cc attachments and get-session;15 new Session verification is temporarily unavailable errors persisted in observability D1.
- Earlier holder task01M7NBB7PJCTYXS7MY1T1DTGZ3 saw intermittent503 on a different exact head before the L9 deploy. At02:29 the standard24h observability gate had72 session-verification errors, all before02:05, plus five historical node/snapshot/GCP groups. Intermittency is established; a common root cause is not.
- No timeout/attempt platform overrides; defaults5000ms and2 attempts. platform_settings row types valid; direct D1 configuration queries349/238ms at02:40. These are controls, not proof of healthy Worker-binding I/O.
- New real BetterAuth/SQLite regressions sign in through OAuth then send missing/forged proof3x, read production get-session/list-accounts repeatedly/concurrently and after61s cache turnover. All50 focused tests pass; session/account tokens unchanged. Synchronous SQLite cannot emulate Cloudflare distributed D1 stalls.
- read-auth-session.ts, admin-settings-cache.ts and d1-session.ts match main0c672. resolveAdminSettingDetailsMany wraps all errors as AdminSettingsUnavailableError, so configuration/decryption errors can resemble D1 unavailability. No secret was read back or decrypted in a runner.
- All created sessions signed out, tail deleted, primary lease released successfully in44224873202; no fixture provider links modified, new principals or VMs created. L9 merge remains blocked until a clean final-head staging regression; failed live runs are not waived.

## Investigation / acceptance

- [ ] Preserve sanitized original error category and operation/attempt timing at the boundary before errors are wrapped; test redaction explicitly.
- [ ] Trace cold/warm configuration and authoritative-session I/O, including cross-request cache/session behavior and request cancellation.
- [ ] Separate Worker/D1 latency, configuration validation/decryption, exhausted deadline and adapter failures using evidence; do not infer from503 alone.
- [ ] Reproduce through production auth routing in real Worker/Miniflare and the distributed staging environment where necessary; no weakening auth validation or increasing deadlines without measured cause.
- [ ] Add discriminating regression coverage for the identified cause and verify concurrent get-session/list-accounts remains healthy.

Source: task01M7KNB1V0BPYHJQSN5MFZBVEW, coordinator01M7JMXS2JRW6QQMB1356ENPM3, PR2830. Related code: apps/api/src/services/read-auth-session.ts, admin-settings-cache.ts, admin-settings-resolution.ts, platform-config-login.ts. Durable evidence: PR2830 Staging Verification; sam/pr2830-visual-evidence (evidence only, never merge).

## PR2830 ordinary authentication I/O audit

Independent source audit: zero D1/external-call delta. Assumptions: valid session, no refresh due, adapter joins disabled, configuration snapshots warm. Endpoint-owned data reads excluded.

| Entry point                                | Before | After | D1 operations                                                            |
| ------------------------------------------ | -----: | ----: | ------------------------------------------------------------------------ |
| requireAuth                                |      3 |     3 | approval1 +session/user2                                                 |
| optionalAuth                               |      2 |     2 | session/user2                                                            |
| raw get-session with accepted cookie cache |      0 |     0 | no session SQL                                                           |
| authoritative get-session                  |      2 |     2 | session/user2                                                            |
| list-accounts                              |      5 |     5 | agent-session precheck2 +cache-stripped handler session/user2 +accounts1 |

Cold/expired configuration adds2 shared reads in both versions: platform_settings and enabled integration credentials. withAuthReadDeadline limit resolution shares the settings snapshot. Due session refresh adds1 UPDATE in both versions. New accountLinkingPlugin hooks match only /link-social and /unlink-account; validateLinkUserInfo does work only for link-account; keepLinkedAccountEmail adds1 lookup only in provider getUserInfo during OAuth, never ordinary session reads. Sources: middleware/auth.ts requireAuth/optionalAuth; routes/auth.ts get-session and generic auth handler; services/read-auth-session.ts withAuthReadDeadline; services/platform-config-login.ts resolveLoginOAuthConfig; services/admin-settings-cache.ts loadOverrides; services/admin-settings-resolution.ts integration credential snapshot; services/account-linking.ts; services/linked-account-identity.ts.

## December 13 bounded investigation — cause still unconfirmed

Separate repair task `01M9PBTXBRQVST6K3YGY4G0BEH` investigated current main
`472c847c7`, preserving the human holds and ownership of [PR3116](https://github.com/raphaeltm/simple-agent-manager/pull/3116)
and PR2993. Canonical Idea: `01M9B59XANXNBHJ2FHXEH1TYS3`; no duplicate idea or
503 repair was created. PR3101's diagnostics and PR3030's existing session-lookup
recovery are already present; neither establishes this occurrence's cause.

### Recovered staging evidence

- At 00:26 UTC, primary staging still served `c787e64a644ff219d406623967ba5c5661814870`
  at 100%, Worker version `f6fbb594-33db-4dd3-ae7e-a4ea336cb7ed`.
  Deployment49038460521 completed at 23:27:33 UTC on December12. Both staging
  leases were free with empty queues at 00:24 UTC; this investigation performed
  no live mutation, deployment, sign-in or provisioning.
- Observability D1 independently confirmed eleven persisted GET503 errors:
  four at 23:01:11.626–23:01:16.432, one at 23:20:08.550, and six at
  23:28:07.022–23:28:11.980 UTC on December12. The six latest errors therefore
  followed deployment completion. Request context contains only request ID,
  path, method and status, not the original cause.
- The checker's legacy `/workers/observability/v1/query` returned403. The
  [current documented telemetry API](https://developers.cloudflare.com/api/observability/telemetry/methods/query/)
  `/workers/observability/telemetry/query` succeeded with managed staging access.
  Its retained source diagnostics correlate all eleven timestamps to
  `auth_read.unavailable`, `failureKind=admin_settings_unavailable`,
  `attemptsUsed=2`, `sessionLookups=0`, with no `d1Category` field.
  This places the observed failure before authoritative session lookup and OAuth;
  it does not identify a D1 outage or a shared cause with older incidents.
- The failing installations request at 23:28:07.255 had application duration0ms;
  its matched Worker invocation recorded wall170ms, CPU8ms and outcome `ok`.
  Its retained trace `0078e69a0222f2e41f35a5a2e242b9aa` exposes no original failed
  configuration operation or child-span error. These measurements do not support
  attributing this request to a five-second timeout.
- The 23:00–23:30 UTC telemetry query found no `decryption_failure` events.
  A structural D1 check found all58 settings rows valid and no persisted auth
  timeout/attempt overrides. Relevant optional Worker override bindings were absent.
  These are bounded controls, not proof of healthy configuration reads or decryption.
- Direct local Cloudflare reads initially returned401; managed-secret execution
  restored read access. No credential value was printed or changed. Telemetry403
  was never treated as zero errors.

### Boundary trace and remaining gap

`middleware/auth.ts:requireAuth` calls
`read-auth-session.ts:withAuthReadDeadline`, which starts `auth.ts:createAuth`
alongside deadline-limit resolution. `createAuth` calls
`platform-config-login.ts:resolveLoginOAuthConfig`; both paths use
`admin-settings-resolution.ts:resolveAdminSettingDetailsMany` and its shared
settings cache. Login configuration also reads the enabled integration credential
snapshot and resolves credential values. Only after configuration succeeds does
`session-lookup-recovery.ts:withSessionLookupRecovery` reach BetterAuth's session
and user lookup. The live diagnostic's zero lookups discriminates this boundary.

The original configuration operation and reason are still missing. Settings
result/shape rejection, cache generation/expiry fences, credential snapshot
failure and wrapped resolver errors can produce the same terminal category.
`admin-settings-cache.ts:readAttempt` can also discard a failed flight's original
category for a later waiter after its first waiter removes the flight. This is a
diagnostic coverage gap, **not an established cause of these 503s**: in an isolated
request auth bootstrap starts first, and the fresh second attempt normally retains
a native D1 category. A cross-request interleaving must be demonstrated before
using that explanation. Signup approval uses its own direct Drizzle query
(`signup-approval.ts:getSignupApprovalConfig`), not this shared cache.

### Next actionable test and ownership

The PR Shepherd coordinator owns resuming or assigning this repair workstream
(`01M9PBTXBRQVST6K3YGY4G0BEH`, Backend Implementation); this bounded
investigation may end without an active symptom-fix implementation. The next
implementation owner should first drive the real authenticated installations
route with actual auth/settings code and a barrier-controlled second request that
starts the shared failed configuration flight. Check the terminal second attempt,
not only an intermediate waiter. Pair it with an isolated native-D1 failure
control, recovered success, authorization denial and redaction controls. Existing
eager-D1 injection in `github-refresh-rate-limit.test.ts` already covers a different
case; repeating it does not attribute staging.

- [ ] Demonstrate or rule out that cross-request classification-loss path through
      the real route, retaining existing retry and deadline budgets.
- [ ] Capture fixed, sanitized operation/reason and elapsed timing **before**
      configuration errors are wrapped; never retain raw exceptions, settings,
      SQL parameters, credentials or identity values.
- [ ] Observe a matching original failure under a normal owned staging lease,
      identify the cause, and only then implement a cause-specific repair with
      regression/negative controls and the remaining `/do` gates.

Baseline verification on unchanged main: the auth deadline, settings foundation
and real authenticated GitHub entry suites passed all60 tests in three files.
Local read-only Cloudflare review did not establish the live root cause.
No product fix, repair PR, CI candidate, staging verification or production release
is claimed. Keep this task open; the canonical noise gate and both human PR holds
remain unchanged. The dependency completion owner `01M9C2ACY0M7JQ6ZD1JEM33M6W`
retains PR3090/PR3091 and was informed that no investigation lease is held.

## December 13 successor — real-route diagnostic repair

Owner: task `01M9Q0DH44YYGNA55DYD9NVNXT`, branch
`sam/complete-next-real-route-9nvnxt`, base main `472c847c786a1d11d85ea1be847a86a589e9d48c`.
The predecessor evidence commit is preserved; only its existing backlog evidence
is carried forward, without merging its branch. Canonical Idea remains unchanged.

- [x] Actual authenticated `/api/github/installations` route regression enters
      `requireAuth` → `withAuthReadDeadline` → real login/settings caches and
      BetterAuth. SQLite evaluates real session/user predicates; D1 I/O and the
      pre-join scheduling boundary are barrier controlled. No auth/settings
      internal result is mocked; D1 results/errors are injected at the I/O boundary. This harness does not model distributed D1 latency.
- [x] A second actual route request starts the failed shared settings flight
      before the first request's terminal attempt joins. On the original code,
      terminal `attemptsUsed=2`, `sessionLookups=0` loses `d1_transient`.
      The isolated native-D1 control retains it. This confirms diagnostic loss,
      **not the original staging 503 cause**.
- [x] Preserve the original sanitized error in the failed-flight waiter after
      starter cleanup (`admin-settings-cache.ts:readAttempt`). Generation,
      replacement, expiry, retry and deadline predicates are unchanged.
- [x] `admin-settings-unavailable.ts:settingsUnavailable` emits fixed operation,
      reason and elapsed milliseconds at the original settings/credential read,
      credential decrypt and setting-resolution boundary before generic wrapping.
      Safe metadata survives wrapping and reaches `auth_read.unavailable`.
      No raw error/cause, SQL, parameters, cookies, settings/credential/identity
      values are retained. The existing encryption failure log now uses a fixed
      reason instead of exception text.
- [x] Real-route controls cover isolated native D1, settings invalid result/shape,
      unrelated canary exception, credential read and decryption failure,
      recovered 200, invalid-session 401 and suspended-user 403. The original
      focused baseline passed 60 tests in three files; the new route suite passes
      eight tests. Explicit elapsed assertion and source-before-terminal ordering
      distinguish the diagnostic from a zero-duration placeholder.
- [x] Independent Cloudflare/security/test/implementation-completion reviews passed; findings addressed. Final live/release validation remains pending.
- [ ] Full current-head CI and local lint/typecheck/test/build.
- [ ] Owned leased staging bounded matching-failure capture, live regression and cleanup.
- [ ] Actual canonical observability-noise 24h/threshold10 PASS; serial release and production smoke.

### Diagnostic-defect post-mortem

What broke: later same-generation failed-flight waiters discarded the original
safe category after the starter removed the in-flight entry. `git blame` locates
this branch in the existing settings-cache implementation; no claim is made that
it introduced the live symptom. Root of the diagnostic defect: cleanup state was
used to reconstruct an error despite the waiter's original exception still being
available. Class: concurrent cleanup loses failure provenance. Earlier eager-D1
coverage did not arrange a second request to own the terminal attempt's flight.
The new barrier-controlled actual-route test is the process prevention, applying
existing rule62 and the vertical-slice rule rather than adding standing guidance.

The eleven December12 503s remain unexplained until a matching live original
boundary failure is captured. Clean retries, no recurrence, or age-out noise PASS
must never be reported as a root-cause repair. The backlog remains open for that
original problem even if the bounded diagnostic repair ships.

### Successor bounded verification — diagnostic repair passes; original cause unresolved

Runtime candidate `61acac7617ae6f7ac48aee98b54df26afd78e543`,
[PR3117](https://github.com/raphaeltm/simple-agent-manager/pull/3117):

- Root lint, typecheck and build passed. Final root test aggregate passed all41
  tasks: API19,193 passed/eight skipped; web5,656 passed. Initial unrelated
  installer-build/web timing failures passed their isolated and full reruns;
  three old blanket-warning assertions were scoped to their actual status/lock
  events, then the full API suite passed. No failure was waived.
- Independent local Cloudflare, security, test and final completion reviews all
  passed; findings addressed. Final-timing surgical mutation removes only the
  failed waiter's cause argument: exactly the shared-flight test fails while
  seven controls pass; restoring it passes all eight.
- [Full ready CI49078735802](https://github.com/raphaeltm/simple-agent-manager/actions/runs/49078735802)
  passed on the runtime candidate, including all Workers shards. External Codex
  review found no issues; Sonar has zero open issues. CodeRabbit was requested
  once when ready; the repository's ready/label request workflows failed at
  startup and its comment reports Review skipped/auto reviews disabled. The
  best-effort wait ended under normal policy; no retrigger or human waiver.
- [Normal primary staging49079017135](https://github.com/raphaeltm/simple-agent-manager/actions/runs/49079017135)
  and smoke passed under this task's lease. Cloudflare independently confirmed
  Worker version `2665f11e-5fea-436c-9b3b-1ad8f3279042` at100%, with the full
  runtime SHA in its annotation. No infrastructure or credential defaults changed.
- One actual bounded Playwright capture ran07:07:21.405–07:08:57.137 UTC on
  December13. Login and authoritative get-session returned200 with session/user
  present. Dashboard, projects and settings passed on375x667 and1280x800
  (six authenticated navigations, expected paths/headings). All twelve actual
  installations requests returned200 in three concurrent batches spanning65.6s;
  durations1,198–2,524ms. Zero console/page errors; sign-out returned200 and the
  browser closed. Two earlier browser launches stopped before any staging HTTP
  request due missing local browser/OS prerequisites; standard installation and
  a secret-free launch check resolved those prerequisites.
- The supported telemetry endpoint returned200 for the bounded07:07:16.405–
  07:09:34.499 UTC window. The positive control returned100 events at its disclosed
  limit100. The targeted bootstrap/auth-unavailable query returned zero matches;
  a separate observability D1 count returned zero matching persisted errors.
  No raw telemetry, exception text, SQL parameters, cookies, credentials or
  identity values were saved in this evidence.
- [Normal lease release49080433369](https://github.com/raphaeltm/simple-agent-manager/actions/runs/49080433369)
  succeeded after live checks. No VM, container or project fixtures were created;
  the test session signed out and the detached local mutation worktree was removed.
- The post-capture canonical noise gate at07:10:38–39 UTC **failed on eleven**
  historical session-verification errors, using the unchanged24-hour window and
  threshold10. Its legacy telemetry403 remains explicitly unavailable, never
  zero. Full current-head CI and actual canonical noise PASS remain release gates;
  this evidence-only task update requires current-head CI again, not another live
  capture of unchanged runtime code.

**The original503 cause remains unresolved.** No matching live original failure
was reproduced, so no cause-specific repair is justified. The exact remaining gap
is the original settings/credential operation and reason for the historical eleven
failures; the repaired sanitized metadata will discriminate a future naturally
occurring matching failure. Clean retries, this quiet bounded window and any later
age-out noise PASS do not prove a root-cause fix. Do not repeat tails or provisioning
indefinitely. Keep the existing backlog/Idea open for the original problem and
preserve all unrelated PR ownership and human holds.

### Late review correction — 2026-12-13

CodeRabbit review6320991098 identified a valid pre-existing unchecked D1 row
narrowing retained by the extracted credential reader. The reader now accepts
unknown rows and validates each independently with the existing snapshot row
schema. A malformed row is skipped; valid rows retain SQL order. The admin
snapshot reuses that schema and retains its whole-array failure policy. Warnings
contain only fixed context/reason and a schema-owned failing field, never stored
provider/kind, credential/identity values or raw parser issues.

Two real-SQLite good/bad/good and all-bad regressions failed before the correction
and pass afterward. The actual authenticated installations route additionally
returns200 with a malformed unrelated BLOB-IV credential, emits one sanitized
skip warning and preserves the selected undecryptable credential503 and auth
401/403 controls. Independent Cloudflare, Security, Test and Completion reviews
PASS (11/11/11/12 focused tests respectively); root lint23tasks,
typecheck38tasks and build19tasks PASS. Full tests and new final-head CI/staging
validation are required after this source correction; prior8eca runtime evidence
does not substitute for them. Original historical503 cause remains unresolved.

## Successor release state — December 14

PR3117 preserves the reviewed diagnostic repair. Its final source candidate
`5548df9f8` passed local validation, independent code/test reviews, full CI and
owned staging/live verification. The unchanged canonical24-hour/threshold10
noise check passed December13 at23:12:59UTC; age-out does not establish a503 root
fix. Strict cleanup remains blocked by one test session from the first18:55
harness run whose sign-out returned415. The corrected run signed out200; the
original record expires December20 at18:55:08.505UTC. One passive verification
is scheduled after that expiry; promised expiry is not cleanup PASS. PR3117 and
the canonical Idea retain the exact evidence and remaining gates. No PR merge,
cleanup waiver, credential readback or repeat failure capture is authorized by
this documentation reconciliation. The original503 cause remains unresolved.

## Bounded successor diagnosis — December 16

Fresh paired staging1 evidence reproduces the same pre-session configuration
bootstrap failure on baseline `fdcd55b10` and human-held candidate `b08b15242`.
The baseline had one rapid mobile Runtime-to-Integrations navigation503 at
01:03:49.717UTC; the candidate had five at01:22:06.296–.897UTC plus a session-detail
503 at01:34:14.802UTC. All seven terminal events report
`admin_settings_unavailable`, attemptsUsed2, sessionLookups0 and no D1 category.
One sample per build cannot establish a relative failure rate. Neither build
contains PR3117's operation/reason/elapsed diagnostic repair.

The candidate owner correlated the retained failures with Worker request IDs:
Worker wall times160–211ms and HTTP-log duration0–5ms measure different scopes.
One sampled installations503 root spans163ms, with direct settings D1 children
140/147ms and an error-persistence child162ms; none records a failed-child reason.
These measurements do not identify an operation timeout or establish the cause.
The earlier GitHub OAuth429s remain a separate failure.

Independent local Cloudflare assessment found baseline `fdcd55b10` and current
main `f06610481` auth/bootstrap/shared-flight sources identical;52 existing focused
tests passed. Main's shipped native D1 classifier does not replace preservation
of a cause discarded by a shared-flight waiter. The distinct composition to test
is cancellation of a flight starter followed by an uncancelled authenticated
installations request joining the same flight. Direct caller cancellation alone
rethrows before the intentional AUTH_UNAVAILABLE503 branch.

The successor adds actual-route controls with real settings/BetterAuth and SQLite
for late success200, native D1 rejection503 on terminal attempt2 with preserved
safe classification, and explicitly simulated orphaned-flight recovery200. All55
focused tests pass, including12 real-route cases. A surgical probe removing only
the existing pre-lookup cancellation fence makes exactly the two new success and
orphan controls fail (10 other route controls pass); restoring the fence restores
all55 passes. Native SQLite execution counts match a healthy-route control after
late cancellation has drained; canary and cookie redaction is checked again then.
Independent Cloudflare, Security and Completion reviews pass; the Test review
confirms the healthy token-access session check and late-continuation drain.
Dropping the starter's timers is a local simulation, not evidence that
Cloudflare drops D1 operations on browser navigation. Runtime Request.signal/D1
cancellation behavior and the failed bootstrap boundary's original safe reason
remain evidence gaps. No cause-specific product repair is justified yet. No new
live login, VM, deployment or staging reservation was made for this assessment.
The separate harness owner retains cleanup-helper work; PR3116's human hold and
PR3117's existing strict cleanup/observed-expiry gate remain binding. The staging
503 cause remains unresolved.

### Additional staging2 control — December 16

The existing dependency owner reported16 persisted AUTH_UNAVAILABLE503s during
one fresh staging2 trial, dashboard-to-project-chat-to-settings navigation at
07:30:54–58UTC on candidate `3e341c5`. Its unchanged canonical24-hour/threshold10
noise gate failed16; the separate scratch binary-upload401 was a harness auth
mistake and does not identify this503 cause.

An independent, read-only supported Workers telemetry query bounded to
07:30:50–07:31:05UTC on `sam2-api-staging2` returned HTTP200/success,16 terminal
events at limit100. All report `admin_settings_unavailable`, attemptsUsed2,
sessionLookups0, with no D1 category or operation/reason/elapsed detail. Only
allowlisted fields were emitted. This confirms the same pre-session bootstrap
signature across installations, not the underlying cause. The retained managed
query is `sx-9cd49468036b95981db1ec0c303a441b6c6fdb9f936072be7b09fbfd17cb5afd`.

This changed evidence justifies one further diagnostic attempt after normal
current-main integration, reviews and full checks: one owned staging deployment,
one bounded navigation capture without VM provisioning, and the merged shared
cleanup fixture's original-cookie revocation proof. Preserve all budgets and
thresholds. A matching safe boundary reason may justify a cause-specific repair;
another clean capture must end with the exact evidence gap, without repeated
tails or provisioning. The existing lost-cookie session's December20 observed
expiry gate still blocks merge. The bounded attempt and its outcome are recorded below; the staging503 cause
remains unresolved.

### Matching primary capture — December 16

Candidate `2013e84ccad16efc9ecfc5929e5c31ee46971c2d` incorporated main's merged
shared smoke-session cleanup normally. Full local lint, typecheck, build and root
41-task test suite passed, as did full current-head CI49746299053 and E2E49746297936.
Independent Cloudflare, Security, Test and Completion reviews passed or had their
findings addressed before the normal owned primary service deployment.
Worker `33610b74-b85d-4725-812e-98afde6b34cd` served that exact commit at100%.
The normal bounded dashboard service smoke passed with strict session cleanup.

One capped-session capture ran08:17:29.922–08:17:58.325UTC. At375px the existing
project chat → Settings → Runtime → Integrations sequence completed, with actual
installations200 at08:17:41.210. At1280px the next Runtime-to-Integrations
transition reproduced AUTH_UNAVAILABLE503. No VM, project or resource was created;
no repeat capture was performed. The new session's canonical teardown passed:
signout200 at08:17:58.140 and the original cookie's cache/refresh-bypassed
get-session200 with JSONnull at08:17:58.300. This does not resolve the older
lost-cookie session's separate strict-cleanup blocker.

Supported telemetry bounded to08:17:25–08:18:04 returned HTTP200/success. One
terminal event at08:17:42.964 for request `39d97837cd5a1c280555cf341812fc81`
reports `admin_settings_unavailable`, attemptsUsed2, sessionLookups0,
operation `setting_resolve`, reason `unexpected`, elapsedMs0 and no D1 category.
Three preceding bootstrap diagnostics name the same operation/reason; none names
a lower settings read, credential read or decrypt boundary. Target queries used
limit100. The positive control requested1 but returned50, which is the disclosed
control size. A two-second request-specific correlation found no allowlisted
exception class or cross-request-I/O/clone/native-D1-network signal. This absence
does not exclude those causes or supply the original exception.

The unchanged canonical primary noise check passed08:22:16UTC:24-hour window,
threshold10, verified observability database identity, both D1 queries ran with
no warnings or skips. This gate result does not prove a503 root fix, nor change
the separate staging2 trial's16-error failure. Primary was normally released
08:27:26.952, holdernone/queueempty; secondary recheck08:27:43.258 was also free
with an empty queue. Sanitized capture and boundary/cleanup/noise/release evidence
are in project Library `/pr-evidence/3117/result.json` and
`/pr-evidence/3117/captured-boundary-proof.json` (file IDs
`01M9YZ2MHGXRS1NP42P9P395X6` and `01M9YZKA4D6FT69C1H20YPC603`).

### Cache-local diagnostic discriminator

Three bounded local probes drove the real authenticated installations route,
settings/BetterAuth and SQLite. A warm snapshot clone canary fault and a fault in
the settings joiner's own timer each reproduced the captured outer-only
`setting_resolve/unexpected/0` signature on terminal attempt2 with zero session
lookups. A load-deadline timer fault instead retained `settings_read/unexpected`.
All three probes passed, with source unchanged. These synthetic faults prove
that the captured signature is ambiguous; they do not prove which occurred live.

The cache's warm clone and flight construction precede its existing catch;
its join/publication catch wraps unexpected failures before recording their local
origin. This is a confirmed diagnostic coverage defect. The bounded follow-up
adds fixed cache-operation metadata before wrapping and permanent real-route
regressions, preserving existing reason classification, auth behavior, retries,
deadlines, generation fences and abandonment recovery. Operations are allowlisted:
`settings_cache_init`, `settings_snapshot_clone`, `settings_flight_start`,
`settings_flight_join` and `settings_snapshot_publish`. Existing lower D1/deadline
diagnostics retain their original operation/reason/elapsed and are not logged twice.

Before repair, exactly the two new route classifiers failed with13 controls
passing; the three new unit boundary controls failed with21 controls passing.
After repair41 tests across three focused files passed. Individually removing
each of the five operation fences makes exactly its intended regression fail,
with the other14 route or23 unit controls passing; restoring the fences restores
passes. Independent Cloudflare56 tests/3 files, Security41/3 and Test97/8 passed,
with no review findings. New candidate full checks and applicable final staging
verification remain normal release gates. No cause-specific behavior
repair or further live capture is justified. The original503 cause remains
unresolved; native D1 remains possible. The December20 observed-cleanup wake and
all normal final-candidate release gates still apply.

## December20 observed cleanup and release constraints

The single passive cleanup wake actually resumed at19:02UTC, after its18:56:09.505
scheduled time. At19:04:38.903UTC, one read-only managed check verified the primary
`sam-staging` database identity and queried only aggregate counts for the original
December13 test-session creation window. HTTP200/success: one matching row,
zero active sessions, one expired session and zero invalid expiry values.
Effective cleanup is now **observed PASS**; physical deletion is not claimed.
No token, cookie, identity or credential values were read back, no D1 mutation
or unrelated session revocation occurred, and no new session or VM was created.
Managed receipt: `sx-d3fdea5bf2ccda00d5f8cf34a3e2f343b2d2179288f074e76e910128ec0b494e`.
The existing wake was consumed; no replacement cleanup timer is needed.

This observation does not identify or fix the live503 cause. The diagnostic
implementation and actual-route regressions remain unchanged. The final candidate
still requires current-main integration, normally leased staging deployment,
service smoke, authenticated installations regression, strict new-session cleanup
and an actual canonical24-hour/threshold10 noise PASS.

A separate production-takeover freeze was announced by the retained owner on the
coordination channel (sequences865/867). The earlier history-restart freeze lift
does not clear it. GitHub independently reports Deploy Production disabled.
No merge/push to main or production workflow run is allowed until that owner
explicitly lifts the new freeze. The authorized production path must be reconciled
after takeover; the former automatic or emergency path cannot bypass this hold.
The live503 cause remains **unresolved**, including the possible native-D1 cause.

## Related

- `2026-12-14-admin-performance-audit-session-verification.md`: reproduced on staging on 2026-12-14
  by rapid admin navigation ("Could not verify your session" mid-run). It may be the same cause and
  gives a repeatable trigger (linked by the 2026-12-14 reconciliation).
