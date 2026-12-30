# Codex through SAM's AI proxy fails on the default model when an effort is set

## Problem

A Codex chat in SAM AI proxy mode with no model chosen runs on `DEFAULT_AI_PROXY_OPENAI_MODEL`
(`gpt-4.1`, `packages/shared/src/constants/ai-services.ts`). OpenAI refuses the first request with
400 `Unsupported parameter: 'reasoning.effort' is not supported with this model`, so the chat answers
only "AI inference failed (400). Please try again."

## Context

- Seen on staging on 2026-12-28 while testing the local AI route; the request went through SAM's proxy
  and got a real OpenAI answer, so neither the route nor the platform key is the cause.
- Codex also warns that it has no metadata for `gpt-4.1` and uses fallback metadata.
- Not checked: whether the effort came from the user's Codex setting or is always sent.

## Acceptance criteria

- [ ] The default model for Codex in SAM AI proxy mode is one Codex supports, with a price in the catalog
- [ ] A test covers the default model together with each effort the settings offer
- [ ] A staging Codex chat in SAM AI proxy mode with no model chosen answers with a tool call
