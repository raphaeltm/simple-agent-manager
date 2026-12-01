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
- [ ] Run validation and local specialist reviews.
- [ ] Deploy and verify live staging; release lease.
- [ ] Complete CI/CodeRabbit, merge, monitor production and private incident count.
- [ ] Note PR on linked idea; complete only after successful production deployment.

## Acceptance
Synthetic first-failure session lookup succeeds automatically through browser and protected API entry points. Persistent errors stay failures; invalid identity never retries or grants access. Writes do not retry. Live staging and basic production smoke pass.
