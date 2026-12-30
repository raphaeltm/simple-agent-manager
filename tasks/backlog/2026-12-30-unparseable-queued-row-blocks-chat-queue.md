# An unparseable queued message blocks every later message in its chat's queue

## Problem

When the first undelivered message in a chat's queue no longer parses (for example its stored
`metadata` is not an object), the prompt-delivery runner skips it on every claim and logs
`prompt_delivery.claim_row_skipped` (`claimDuePromptDeliveries` in
`packages/project-data/src/do/prompt-delivery.ts`). The row stays undelivered, so the ordering check
(`noEarlierDeliverySql`) still treats it as the head, and later messages in the same queue are held
until the row expires and is retired by its TTL. A fresh-start wake also falls back to its recovery
prompt for such a head (`freshStartQueuedPrompt` in
`packages/project-data/src/do/fresh-start-queued-prompt.ts`), and that prompt then refers to a
follow-up that never arrives.

This is behaviour on `main`; #3405 only added a warning for the fresh-start case.

## Context

Found by the cloudflare-specialist read of #3405's CodeRabbit fixes on 2026-12-30, from code. Not
seen on staging; no production row of this shape is known.

## Acceptance Criteria

- [ ] An undelivered queue row that cannot be parsed is retired (marked not delivered, with a
      reason and a log naming the row) instead of being skipped on every claim.
- [ ] A later message in the same queue is delivered without waiting for the bad row's expiry,
      proven with a real SQL test that seeds a malformed head and a valid second message.
- [ ] The fresh-start path and the runner agree on the outcome for such a row.
