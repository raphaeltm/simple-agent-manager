# Preserve the current terminal attachment on stale disconnect

## Problem and preflight
Two views can own historical references to one PTY. Closing the first clears the second writer and starts orphan cleanup. Classification: business-logic-change, infra-change. No external API or wire contract changes. Constitution II/X/XI/XIII: preserve processes, use existing locks and grace configuration, add no dependencies or limits.

## Research
- `server/websocket.go`: multi-terminal cleanup acts on IDs, independent of current writer. Reattachment and writer installation are separate operations.
- `pty/manager.go`: orphan and reattach serialize through manager/session locks; ownership check must share those locks with orphan/timer changes.
- Single-terminal handler creates a fresh session per connection but exposes it to multi-terminal listing/reattach; its unconditional close and private output reader need ownership protection too.
- Prior lessons: July 15 PTY race hardening and July 18 disconnect cleanup. Tests must drive actual socket disconnect and own ordering (rule 62).
- Existing release resolver hashes agent inputs; this change rotates the required agent version automatically, preserving busy stale VMs. No manual version pin.

## Checklist and acceptance
- [ ] Socket regression: A creates, B reattaches, A disconnects; prove red before fix, then output and no orphan after grace.
- [ ] Sole owner disconnect still orphans and reaps after grace.
- [ ] Cover single-terminal to multi-terminal takeover; sole single disconnect still closes.
- [ ] Atomic attachment ownership and cleanup; timer state cannot race reattach.
- [ ] Keep changed source files below size ceiling by separating attachment lifecycle / handlers as needed.
- [ ] Run Go race tests, vet/build and repo validation; review with local specialists.
- [ ] Deploy via available staging service; fresh VM heartbeat; two browser contexts and output beyond grace; clean up.
- [ ] PR, CodeRabbit request/wait, CI, merge, main CI; no production deploy.
- [ ] Note PR on idea 01MACBQP6BX9PGS2QBHGN3023G; complete idea only in production. Record next-release verification if unreleased.

## References
`specs/012-pty-session-persistence/spec.md`, rules 54 and 62, idea 01MACBQP6BX9PGS2QBHGN3023G.
