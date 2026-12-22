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
- [x] Socket regression: A creates, B reattaches, A disconnects; prove red before fix, then output and no orphan after grace.
- [x] Sole owner disconnect still orphans and reaps after grace.
- [x] Cover single-terminal to multi-terminal takeover; sole single disconnect still closes.
- [x] Atomic attachment ownership and cleanup; timer state cannot race reattach.
- [x] Keep changed source files below size ceiling by separating attachment lifecycle / handlers as needed.
- [x] Run Go race tests, vet/build and repo validation; review with local specialists.
- [x] Deploy via staging service; fresh VM heartbeat; two browser contexts preserve output; cleanup. Enabled-grace proof is in real-socket Go tests, per coordinator clarification below.
- [x] Ready PR #3191, CodeRabbit request/skip, full CI and final specialist reviews. Merge/main CI tracked in PR and local workflow state; no production deploy.
- [x] Note PR on idea 01MACBQP6BX9PGS2QBHGN3023G; complete idea only in production. Record next-release verification if unreleased.

## References
`specs/012-pty-session-persistence/spec.md`, rules 54 and 62, idea 01MACBQP6BX9PGS2QBHGN3023G.

## Implementation and regression evidence
- Each attach receives an opaque token bound to the exact Session. Manager locks make writer replacement, orphan state and timer cancellation atomic. Stale cleanup is a no-op; current multi owner disconnect orphans, current single owner closes.
- Reattach claims with a nil writer, replays scrollback, then compare-installs live output. This preserves existing replay order and prevents delayed replay from reclaiming ownership. Existing buffer-snapshot-to-writer-enable gap is unchanged.
- `TestTerminalWS_StaleDisconnectPreservesNewAttachment`: real sockets and shell. Before fix, multi failed with orphan count 1; single failed because PTY was closed. Final test asserts output before/after grace, then current-owner orphan and actual process reaping.
- `TestAttachmentOwnershipGuardsOrphanTimer`: explicitly checks timer nil after stale disconnect; stale writer, orphan and timer guards were individually removed and each test failed as expected, then restored.
- Local go-specialist and test-engineer reviews ADDRESSED replay-order finding; constitution PASS. Completion/doc-sync local implementation checks pass; live gates remain pending.
- No wire, auth, environment or API changes; no spec edits outside spec context. Existing multi-view/persistence contract is repaired.
- Workflow deviation: protected main rejected task-only push (required Durable Object Workers); task planning commit is on the assigned SAM feature branch. Existing workspace used; unrelated `.codex/config.toml` edit is excluded.

## Post-mortem
What broke: closing an old view silenced the new view and could reap its shell.
Root cause: session-ID-based cleanup outlived writer ownership; legacy single-terminal close had the same stale-owner assumption.
Class: stale cleanup after ownership handoff.
Why missed: reconnect tests disconnected A before attaching B, so none exercised overlapping views.
Process fix: actual WebSocket takeover/disconnect regression plus guard-deletion discrimination under rule 62. Preserve this interleaving in CI rather than testing only helpers.

## Final source organization
The multi-terminal handler remains in its original `websocket.go`; shared authentication/upgrade helpers moved to `websocket_connection.go`, and legacy handler/dimensions live in `websocket_single.go`. This keeps all changed source files below 500 lines without moving/reclassifying the unchanged large message switch. Existing repeated protocol error messages use named constants; new test scenario and dimension parsing helpers reduce actual new complexity. No quality suppression/configuration changes.

Local final validation: full Go race suite31 packages pass; pnpm full serial suite41/41 tasks pass (API19306 pass/8 skip, web5658 pass). Vet/build/lint/typecheck pass.

## Live staging and completion evidence
Installation job15a066d40789236011fc908a4506d2fc deployed030819347 at07:19:55 UTC; required agent releasee373d0ba27817eb9adcf6f16612299f022edf792. Preclean API/D1 zero nodes. Fresh node01MAE9ZQ94CHB9DKPBZXZRNTKD heartbeat07:24:29.755 with exact release (~3m44 from request); fresh workspace01MAE9ZQJDNTZ746RYAT69KWT2 running07:27:30, new chat4bd129b9-b1c5-47ba-a822-5b0b2a06e331 bound.
Desktop1280x800 + mobile390x844 actual UI contexts attached samePTY280f1c9e-f6e2-4950-b984-2e16f6ca2a45. Mobile received seven real shell markers over35340ms after desktop closed. Evidence: https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MAEAKJFC91K1H6XJDTACE15A (inspected). Smoke12pass/1optional performance skip. Chat stopped, workspace absent, node deletion confirmed D1[]07:33:21; staging released07:33:36 holdernone/queueempty.
Evidence boundary: config.Load defaults PTY_ORPHAN_GRACE_PERIOD=0; Manager.orphanSession starts timers only for >0. Live test proves writer handoff under default disabled reaping. Positive150ms real-WebSocket Go test proves no stale timer and actual sole-owner reaping. Dispatching coordinator explicitly accepted split evidence without new config plumbing (event46d9773e-6292-483c-a6a4-91794ce3d35d); no human waiver or enabled-live-timer claim. Final completion validator/doc-sync PASS on this clarified scope.

## Release follow-through
PR https://github.com/raphaeltm/simple-agent-manager/pull/3191. After merge monitor its main CI. Expected release is next06:00UTC daily tag carrying green main, owner approval required on production installation service. After approval verify health/version, current agent release on a fresh/current node, then minimal normal terminal smoke. Record production evidence on idea01MACBQP6BX9PGS2QBHGN3023G before completing it. Until then idea stays open. Never run Deploy Production.
