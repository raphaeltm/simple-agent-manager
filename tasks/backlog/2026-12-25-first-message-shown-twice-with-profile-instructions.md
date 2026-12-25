# A first message can still be stored twice when the agent is sent more than the person wrote

## Problem

`persistMessageBatch` (`packages/project-data/src/do/message-batch.ts`) drops the agent's own copy
of a user message when the same text is already stored. The row written at submit holds the
message alone, so the copy only matches when the agent was sent exactly that text.

Slice 4 of Inbox v2 (PR #3264) closed the case seen on staging: a first message sent with files,
where the agent is also sent the generated "Attached Files" list. Two more cases follow from
reading the code and were not reproduced:

- A profile with `systemPromptAppend`: the VM path sends `message + "\n\n" + append`
  (`buildVisibleInitialPrompt`, `apps/api/src/services/agent-bootstrap-prompt.ts`), with or
  without files. Without files nothing marks where the person's text ends.
- An Instant chat whose first message has `@mentions`: the agent is sent the enriched text.

In both, the chat would store and show the first message twice, the second time with the extra
text.

## Context

Found by the cloudflare-specialist review of the slice 4 fix on 2026-12-25. The duplicate for
files was observed on staging2 on `73587f95c`; these two are inferences.

## Acceptance criteria

- [ ] Reproduce each case on staging, or show from a test through the real submit path that it
      cannot happen.
- [ ] If it happens: the agent's copy is recognised as the stored message without widening the
      match to text a person could have sent separately (rules 67 and 74). Prefer an identity the
      submit path hands to the runner over comparing text.
- [ ] A test through the Durable Object with a control message that must be kept.
