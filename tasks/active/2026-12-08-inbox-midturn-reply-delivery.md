# Inbox replies must reach a running turn

## Problem and preflight
Second human reply was invisible to a running agent for 85 minutes while withAgent was true. No private message text or raw logs belong in GitHub.
Classes: cross-component-change, business-logic-change, public-surface-change, docs-sync-change.
Trace: browser reply route → operations D1 reservation → authorized sendChat → ProjectData acceptance/alarm → VM adapter → current session target → receipt. Inbox replies currently default to queue; busy prompt retries wait for turn end. withAgent currently means only an unacknowledged ledger row exists.
Production: acceptance at 22:53:22.707Z; replacement wake at 22:48:45.797Z; prompt start at 22:48:50.070Z. Canonical receipt inspection pending.
Reuse existing steering and queued fallback. Preserve permission rejection before delivery, and queue attachment/oversize payloads. Keep inbox list/count D1-only; mirror outcomes to ledger if needed, with configurable pending deadline. Pending reply IDs survive every delivery outcome.
Use provided isolated checkout and assigned branch; main is protected. Preserve preexisting config modification.

## Checklist
- [ ] Canonical production receipt and exact cause
- [ ] Real-entry regression red before fix, green after
- [ ] Mid-turn steering after workspace replacement
- [ ] Idle reply exactly once; permission and attachment controls
- [ ] Bounded pending/failed visibility across detail/list/count/agent
- [ ] Respond refusal names pending IDs
- [ ] Documentation, lint/typecheck/test/build and specialist reviews
- [ ] Live staging two-reply exchange and cleanup
- [ ] Ready PR, CI, CodeRabbit; honor runner Health Check hold
- [ ] Idea PR note and coordinator handoff; complete idea only after production

## Release
If staging's sole failure is runner Health Check, verify live then hold ready PR without merging. Production validation is normal-operation smoke only.
