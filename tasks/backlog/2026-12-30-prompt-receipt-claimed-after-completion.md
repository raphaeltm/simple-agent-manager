# A prompt delivery can stay in flight when its attempt ends before the claim

## Problem

`handleVersionedPromptDelivery` (`packages/vm-agent/internal/server/agent_prompt_delivery.go`) admits the
prompt with `AcceptPromptRecorded` and claims the delivery receipt only afterwards (`ClaimPromptDelivery`).
A process exit, an eviction or a stop can complete the attempt in between. Its observer calls
`CompletePromptDelivery`, which updates only `in_flight` rows
(`packages/vm-agent/internal/persistence/execution_protocol.go`), so nothing changes. The claim then succeeds,
SAM gets 202, and `AcceptedPrompt.Run` returns at once because the attempt is no longer active. The receipt
stays `in_flight` and the message counts as delivered, though it never ran.

The turn record is cleared correctly; only the receipt is affected. The window is small and it has not
been reproduced. The same order exists on `main` before #3405.

## Context

Found by the go-specialist review of #3405's merge of `main` a31755cfc (2026-12-30). The queued start in
#3405 already claims inside the record step (`takeDelivery` in `agent_session_start_helpers.go`), which closes
the same window for that path.

## Acceptance Criteria

- [ ] The `/prompt` delivery path claims its receipt inside the record step (or otherwise orders the claim
      before any completion can run), so a completion that comes first leaves the receipt unclaimed.
- [ ] A test with controlled ordering completes the attempt between admission and claim and asserts that
      the delivery is not answered 202 and its receipt is not left `in_flight`; red with the current order.
