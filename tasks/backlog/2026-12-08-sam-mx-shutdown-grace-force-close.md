# sam-mx shutdown grace does not force-close remaining connections

## Evidence and scope
Found during local Go review of CI fixture fixes in PR #3068. This pre-existing product defect is independent of the test harness Close/Shutdown race fixed there; defer to a product change with staging verification.

`deploy/selfhost/sam-mx/main.go:serveUntil` calls `server.Shutdown(ctx)` then `server.Close()` on error. In installed go-smtp v0.26.0 (`server.go:262-320`), Shutdown closes `s.done` before waiting for connections; Close sees that closed channel and returns ErrServerClosed without closing connections. Therefore the timeout fallback does not enforce the comment's promise to close what remains. The ordinary main path may exit soon after, but callers that keep running retain active sessions. This finding comes from source inspection, not a live incident or a reproduced timeout test.

## Acceptance criteria
- [ ] Reproduce with a blocked real SMTP delivery and a short configured shutdown grace; prove whether the connection/gateway request remains open after serveUntil returns.
- [ ] Choose one shutdown owner that can drain then force-close connections without depending on go-smtp Close after Shutdown; consider a tracked listener or upstream fix.
- [ ] Cover successful drain, grace expiry, and stop arriving before Serve registers the listener with explicit barriers (the test harness now uses a first-Accept readiness barrier).
- [ ] Confirm stop-before-Serve cannot leave an unclosed listener; do not broaden from inspection to a claimed live failure without evidence.
- [ ] Deploy product changes to staging and verify receiver shutdown with an in-flight SMTP delivery.

No product behavior is changed by PR #3068; only its test harness startup and shutdown ownership are synchronized.
