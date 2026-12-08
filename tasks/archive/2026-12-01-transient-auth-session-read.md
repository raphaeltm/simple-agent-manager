# Recover transient session lookup failures

## Problem and scope
A temporary database failure during session verification must recover automatically when the next read succeeds. Persistent failures retain manual recovery; missing/expired identities remain unauthenticated. Do not retry writes or change overload mitigation.

## Research and preflight
Classes: business-logic-change, security-sensitive-change, docs-sync-change.
Browser useSession calls GET /api/auth/get-session → authRoutes → readAuthSession → withAuthReadDeadline → createAuth → BetterAuth handler → internalAdapter.findSession → adapter.findOne(session, token, join user). Authenticated API routes call requireAuth → same deadline helper → api.getSession. Nested middleware memoizes successful authentication per request. ProtectedRoute displays the existing manual retry card on unresolved verification errors.
BetterAuth can refresh or delete sessions after lookup, so retry only adapter.findOne for session, never the handler for D1 errors. BetterAuth wraps driver causes into FAILED_TO_GET_SESSION and HTTP serialization hides that cause. Recover before that wrapper using the library's typed adapter interface.
Reuse performance.authReadAttempts (default 2, range 1–3) and existing outer deadline (default 5 seconds). Every authenticated request has one lookup, normally two SELECTs. No healthy-path additional queries; settings use the existing cache; retries consume the resolved limit after failure. Every recovery layer shares one request-wide lookup budget: at most 2 lookups / 4 SELECTs by default, 3 lookups / 6 SELECTs at the maximum setting, even with combined timeouts/transient failures. Response time remains bounded by the existing outer deadlines (10 seconds default, 90 seconds maximum). Timed-out operations cannot be cancelled by D1, but cannot start additional retries after expiry. Only session+user joins count: deletion's separate pre-read stays outside recovery so expired identity cleanup still returns denial with a one-lookup budget.
The project-authorization backlog task is a different lookup and stays out of scope.

## Checklist
- [x] Add failing real-route tests using real BetterAuth and SQLite with transient D1 injection.
- [x] Retry only session adapter reads on d1_transient using existing configurable budget.
- [x] Cover persistent, non-transient, unauthenticated/expired, and write failures.
- [x] Update recovery documentation and setting description.
- [x] Run validation and local specialist reviews. Full CI46593485352 passed on runtime head eb2535db9241152b9ff454297907d2e441d2c4e0; all local specialists passed; incremental GitHub review found no issues.
- [x] Deploy runtime to staging, verify live authentication and protected navigation, release lease.
- [x] Complete full CI, specialist reviews and CodeRabbit request/skip.
- [ ] Obtain green staging workflow or explicit human exception for its failed runner health check.
- [ ] Merge, monitor production deployment and verify private incident count.
- [x] Note PR on linked idea.
- [ ] Complete linked idea only after successful production deployment.

## Acceptance
Synthetic first-failure session lookup succeeds automatically through browser and protected API entry points. Persistent errors stay failures; invalid identity never retries or grants access. Writes do not retry. Live staging and basic production smoke pass.

## Validation and release followthrough
PR: https://github.com/raphaeltm/simple-agent-manager/pull/3030
Runtime head eb2535db9241152b9ff454297907d2e441d2c4e0 passed full CI46593485352 and final incremental review. Task-completion validator: implementation PASS; release monitoring pending. This record moves administratively under the explicitly invoked /do workflow; the SAM task and linked idea remain open.
Staging Worker version604e509e-5705-4fc8-99b8-8730d912581d runs that runtime commit at100%. Health200; real Chromium uncached session lookup200, protected agents200, dashboard/projects/settings load, anonymous agents401. Full browser smoke passed at2026-12-01T07:28:40Z. Lease release46598534387 succeeded and lease confirmed free.
Deploy workflow46593577072 failed only its runner Health Check after successful upload. Merge remains blocked pending green workflow or explicit human exception. Separate GitHub OAuth availability behavior was investigated and confirmed pre-existing; its route and token lookup are unchanged here.
Production deployment, post-deploy observation and linked-idea completion remain pending. Durable followthrough lives in the PR and local .do-state.md. No production diagnostics are published in this record.

Incremental review found that late settings could discard an already successful first read. Track full-operation settlement so only unfinished work is fenced before retry limits are released. Two completed-read controls (attempt budgets1 and2) failed before the fix, now pass with the original session and exactlyone read. Focused52tests/3files, API lint and types pass; security/Cloudflare incremental review PASS. This runtime revision requires renewed staging verification before merge.
