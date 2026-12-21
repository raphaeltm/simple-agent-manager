# Verify native Gemini Helium and Mistral 5 compatibility before adding picker entries

## Problem

Official December21 sources announce stable Gemini Helium and Mistral5 Flash/Nano public previews, but this week's real staging probes could not validate the native harnesses. The maintenance PR3183 leaves these native choices out and refreshes the independently supported models.dev gateway catalog. Do not equate gateway availability with native harness compatibility.

## Evidence and reproduction

- Gemini source: https://aistudio.google.com/docs/models/gemini-helium ; function calling supported. Official Gemini CLI0.61.0 package preserves arbitrary model IDs and unknown chat models inherit chat-base without thinking budget/level overrides. Code evidence: https://github.com/google-gemini/gemini-cli/blob/v0.61.0/packages/core/src/services/modelConfigService.ts . No newer minimum established.
- Mistral sources: https://docs.mistral.ai/models/mistral-5-flash and https://docs.mistral.ai/models/mistral-5-nano explicitly list `mistral-5-0-flash`/`mistral-5-0-nano`, Preview, chat/function calling. Official Vibe2.25.8 wheel forwards raw model names with thinking=off. SAM dynamically registers raw IDs via `packages/vm-agent/internal/acp/vibe_config.go:generateVibeConfig`; investigate why the live session did not expose the requested entry.
- On staging `sammy.party`, candidate f4d056c1ef1b3161c4a1db19eb82eaf55c691888, create a scratch artifacts project and an agent profile with runtime `cf-container`, explicit native model, maxTurns1/timeout3min. Start via `POST /api/projects/:projectId/sessions/start`, ask for one fixed marker. Query session messages/state plus `GET /api/admin/observability/errors?workspaceId=<owned fixture>&limit=10` for the provider detail. No credential values needed or extracted.
- Gemini fixture task01MABZ058DG6A16PS3S04P0CW1, session2ef32af2-d138-4058-8c6e-a95d45b686df, workspace01MABZ05V9H1V69SGZSFKQZ3G3 at09:30UTC: prompt ended without assistant output. Provider HTTP402 RESOURCE_EXHAUSTED: prepaid credits depleted. ACP also reported the model config option unavailable. Billing refusal does not establish model/harness compatibility or incompatibility.
- Vibe fixture task01MABZ5NHA7ABN7490SASKEXVX, session5e2e141e-1f00-4296-ba74-4b7d2c139887, workspace01MABZ5P4TM6Y11P0VQP56B94S at09:33UTC: ACP rejected `model='mistral-5-0-flash'` as unsupported config option. Prompt then used `mistral-vibe-cli-latest` and failed invalid API key. Both configuration and credential issues must be resolved; a successful fallback prompt would not prove the requested model ran.
- Both sessions stopped via the real stop endpoint, returning workspaceDeleted=true. Subsequent workspace/node DELETEs returned404, confirming cleanup. No Nano retry with the same invalid key. Raw/private logs and auth files are scratch only; no secrets or raw log lines committed.

## Checklist / acceptance

- [ ] Inspect pinned native runtime/config/model-selection path and bundled SDK; reproduce requested-ID selection with deterministic harness tests.
- [ ] Fix confirmed adjacent config gap or coordinate a runtime upgrade across manifest/VM/Instant pins if evidence requires it; no speculative upgrade.
- [ ] Use valid staging provider credentials and an account with credits; do not alter credentials/funding without authorization.
- [ ] Complete one bounded upstream prompt per new native model through the actual supported harness; prove actual selected ID, not default fallback.
- [ ] Add native picker entries and focused catalog/API tests only after proof. Keep OpenCode IDs independently source-backed.
- [ ] Local specialist review, quality, owned staging verification/cleanup, CI and authorized release gates.

Existing production takeover freeze applies independently; this task grants no merge/deploy/funding authority.
