# Supported agent model catalog refresh (2026-12-21)

## Request and preflight

Recurring `/do` maintenance authorized through green CI, merge and production smoke. Use SAM-provisioned checkout and output branch `sam/weekly-model-catalog-update-ae35c3`; main is protected (previous refresh records rejected task-only pushes). Preserve unrelated `.codex/config.toml` edit.

Classes: external-api-change, cross-component-change, public-surface-change. Source-backed catalog data only. Constitution X/XI: existing interfaces, no operational settings or dependencies added. Official primary sources used; Context7 unavailable.

## Research and impact

Seven supported agents in `packages/shared/src/agents.ts:AGENT_TYPE_VALUES`; six static catalogs, Amp harness-managed. Data trace: `packages/shared/src/model-catalog.ts:getModelGroupsForAgent` -> `apps/api/src/services/model-catalog.ts:getModelCatalogForAgent` -> `apps/api/src/routes/model-catalog.ts` -> `apps/web/src/components/ModelSelect.tsx`. Browser uses shared fallback; OpenCode API prefers dynamic/cache models.dev (`MODEL_CATALOG_SOURCE_URL`, default https://models.dev/api.json), providers `opencode` and `opencode-go`, excluding deprecated records. No HTTP shape or custom-ID changes.

Primary sources checked December 21:

- Claude https://platform.claude.com/docs/en/models/overview , https://platform.claude.com/docs/en/about-claude/model-deprecations , https://code.claude.com/docs/en/model-config . Public models already present. Restricted Mythos excluded. Opus4.5 retirement Jan22 2027 and Sonnet4.5 retired Nov30 already reflected. No native changes.
- Codex https://developers.openai.com/codex/models (redirects https://learn.chatgpt.com/docs/models) and https://developers.openai.com/api/docs/deprecations . GPT6.3 latest, existing models and Dec23 Sol/Terra notice retained. No justified additions.
- Gemini https://ai.google.dev/gemini-api/docs/models and https://aistudio.google.com/docs/models/gemini-helium . Add stable `gemini-helium`, text generation + function calling supported. https://ai.google.dev/gemini-api/docs/deprecations confirms Argon existing-project routing to Carbon from Dec15; existing label retained. Specialized audio/image/managed-agent models excluded.
- Antigravity https://antigravity.google/docs/models/ and https://antigravity.google/docs/acp . Native CLI offerings are account/client dependent. SAM still pins standalone agy-acp-server1.4.5 (`packages/vm-agent/internal/acp/antigravity.go`); preserve its five verified Gemini options rather than assume new native CLI choices are exposed by pinned server. Prior Dec7/Dec14 audits document this distinction.
- Mistral https://docs.mistral.ai/models , https://docs.mistral.ai/resources/release-notes , https://docs.mistral.ai/models/mistral-5-flash , https://docs.mistral.ai/models/mistral-5-nano . December17 public previews support chat/function calling; add documented version IDs `mistral-5-0-flash` and `mistral-5-0-nano`, labeled Preview. https://docs.mistral.ai/inference/model-lifecycle and models retirement table confirm existing Codestral/Medium labels. Raw API IDs registered by `packages/vm-agent/internal/acp/vibe_config.go:generateVibeConfig`.
- OpenCode https://opencode.ai/docs/models and frozen https://models.dev/api.json snapshot (ignored `.tmp/model-catalog/models-dev-2026-12-21.json`):125 active ID/name pairs (93 OpenCode +32 Go), versus117 static. Add12, remove4, rename4 DeepSeek display names from source. Preserve upstream group names. No inferred gateway IDs.

Rule52 retired-default outage reviewed. `PLATFORM_AI_MODELS` supports Claude/Codex (and Workers AI), not native Google/Mistral/OpenCode; these changes need no proxy pricing/default changes. Existing cross-catalog invariant retained.

## Checklist and acceptance criteria

- [x] Determine supported agents, map consumers and audit all six static catalogs against primary sources.
- [ ] Add source-backed Gemini/Mistral models and exactly match125 active OpenCode ID/name pairs.
- [ ] Update focused catalog and API fallback/consumer tests, demonstrate failure against prior data.
- [ ] Shared lint/typecheck/test/build and focused API/web contracts pass.
- [ ] Independent completion/test/constitution/docs review; address all findings.
- [ ] Draft PR -> ready, green full CI and CodeRabbit request/wait, resolved reviews.
- [ ] Staging deploy and live model endpoint/selector verification, release lease.
- [ ] Merge green PR, production deployment/smoke and SAM completion.

No public docs enumerate this changing fallback snapshot; task and PR contain source evidence. No UI implementation or layout changes.
