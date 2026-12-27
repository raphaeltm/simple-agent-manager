# VM agent JWKS key set stops refreshing in the background

## Problem

`NewJWTValidatorWithTimeout` in `packages/vm-agent/internal/auth/jwt.go` passes a context that
has a timeout (and a deferred `cancel()`) to `keyfunc.NewDefaultCtx`. keyfunc uses that context
for the whole life of its background refresh goroutine, not only for the first fetch. When the
constructor returns, the context is cancelled, so the periodic refresh stops. After that the
key set changes only when a token with an unknown `kid` triggers a refresh on demand.

Result: a key the control plane has retired stays in the agent's cached set until a token with a
new `kid` arrives. Key rotation on the control plane therefore does not reach a running agent on
the schedule the rotation assumes.

## Context

Found by the go-specialist review of PR #3313 (task 01MAVMT6SHJQDNRJ1FQH7J7XX2). This code
existed before that PR and was not changed by it. The restart check in that PR validates the
saved credential through this validator, which is why the reviewer read it.

## Acceptance Criteria

- [ ] Use the timeout only for the initial fetch. Give the refresh goroutine a context that lives
      as long as the validator, and cancel it in `Close()`.
- [ ] A test with a fake JWKS server shows a background refresh after construction. It must fail
      against the current code.
- [ ] A test shows `Close()` stops the refresh goroutine and does not leak it (run with `-race`).
- [ ] Check keyfunc's current docs (Context7) for the refresh interval and the
      unknown-`kid` rate limit, and record them in the PR.
