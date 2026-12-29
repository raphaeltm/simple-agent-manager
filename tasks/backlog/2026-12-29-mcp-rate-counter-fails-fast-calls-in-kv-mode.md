# SAM tools calls fail with 500 in a long quick burst from one chat

## Problem

On an installation that still counts SAM tools requests in KV, a chat that makes more than about ten SAM
tools calls in quick succession gets a 500 for most of the rest. The documented limit is 120 calls a
minute, so they should all pass.

## Context

Found on staging2 on 2026-12-29 (build `6b597f728`) by a benchmark for PR #3348, which does not change
this code. One chat with the ordinary direct SAM tools address made its calls one after another: 74 of the
99 `/mcp` requests logged between 06:04:00Z and 06:05:00Z were answered 500. A chat using the new internal
address saw the same.

In both chats the first 10 or 11 calls passed at about four a second, and after that about one a second
did. The four or five calls of an ordinary start always passed. The coding agent sees a failed tool call;
the counter runs before the tool, so the tool did nothing and a later try is safe. SAM does not retry.

Cause, from reading the code; the stored error text is redacted, so it is not confirmed from a log line:

- `checkMcpRateLimit` (`apps/api/src/routes/mcp/_helpers.ts`) writes one KV key per chat and window on
  every call, and nothing catches a failed write. Workers KV accepts one write a second to the same key
  and answers more with a 429, which `put` throws.
- The replacement, a Durable Object counter without that limit, is used only after an activation record
  exists (`docs/architecture/reliability-c-storage-rollout.md`).

Two gaps:

1. Only a GitHub workflow that someone starts by hand (`reliability-storage-activation.yml`) creates the
   record. No migration, deploy step or installer step does, so every new installation stays on the KV
   counter for good.
2. The failed counter write is not caught, so the tool call fails with a 500. It is neither let through nor
   told to retry.

Checked on 2026-12-29: production has the record, so it is not affected; staging2 does not have it.
`staging` was not checked.

## Acceptance criteria

- [ ] Confirm the cause from the real error, and whether `staging` is in KV mode too.
- [ ] A new installation uses the Durable Object counter without a manual step.
- [ ] While KV is still used, a failed counter write does not fail the tool call.
- [ ] 60 calls one after another from one chat all succeed on such an installation, and the 121st call in
      one window is still refused with 429.
