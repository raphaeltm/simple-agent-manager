# Refresh supported agent model catalog (2026-12-07)

## Request / preflight
Recurring /do maintenance, explicitly authorized through green CI, merge and production smoke. Existing SAM workspace and output branch `sam/weekly-model-catalog-update-5df19d`; task stays on branch (main protection rejects task-only pushes per previous refresh). Preserve unrelated `.codex/config.toml` edit.

Classes: external-api-change, cross-component-change, public-surface-change. Curated provider model data; no new API, defaults, auth, runtime installs or UI implementation. Constitution X/XI: source-backed data, no operational settings added. Context7 unavailable; live official sources consulted before implementation.

## Research and impact
- Seven agents in `packages/shared/src/agents.ts:AGENT_TYPE_VALUES`; six static catalogs, Amp harness-managed.
- `model-catalog.ts:getModelGroupsForAgent` -> API `services/model-catalog.ts:getModelCatalogForAgent` -> `routes/agents.ts` -> web `components/ModelSelect.tsx`. Non-OpenCode catalogs static; OpenCode defaults to https://models.dev/api.json, provider IDs `opencode`/`opencode-go`, excludes deprecated records; static fallback must preserve active ID/name pairs. Existing custom-ID support unchanged.
- Claude overview https://platform.claude.com/docs/en/models/overview and https://platform.claude.com/docs/en/about-claude/model-deprecations checked Dec 7: Sonnet 4.5 retired Nov 30; remove picker and proxy entry, add retired regression. Opus 4.5 deprecated Nov 23, retires Jan 22 2027; retain with explicit label in both catalogs. Other public models unchanged; restricted Mythos excluded. https://code.claude.com/docs/en/model-config verifies existing 1M selectors.
- Official Codex models redirect to https://learn.chatgpt.com/docs/models: GPT-5.6 Sol/Terra removed from most pickers Dec 2; auto-migration Dec 23. Retain for API access/exceptions but label retiring. https://developers.openai.com/api/docs/deprecations checked. GPT-6.2 current but SAM manifest remains CLI0.160.0/ACP2.1.1; previous real prompt probe failed this pair. Existing follow-up `tasks/backlog/2026-11-23-codex-gpt62-runtime-compatibility.md` owns coordinated runtime upgrade; do not expose incompatible choices.
- Gemini https://aistudio.google.com/docs/models and https://aistudio.google.com/docs/deprecations: Argon deprecated, routes to Carbon Dec 15. Gemini2.5 Pro/Flash now route to3.8/3.5 Flash-Lite since Dec1; preserve useful aliases with current labels. Flash-Lite remains available to existing users. No audio/image/live-only models added to coding agent.
- Antigravity https://antigravity.google/docs/models/ , /docs/cli/acp/ and /docs/changelog/ checked. SAM still pins standalone ACP1.4.5, whose five Gemini options were verified in Nov5/Nov16 audits; current native CLI's broader account-dependent list does not justify expanding old standalone server. Preserve IDs.
- Mistral https://docs.mistral.ai/models , https://docs.mistral.ai/models/zai-glm-5-4 verifies GA ID `zai-glm-5-4`, chat + function calling. https://docs.mistral.ai/vibe/code/cli/configuration supports raw model IDs; SAM `vibe_config.go:generateVibeConfig` dynamically registers them. Add GLM5.4. Codestral deprecated Nov30, retires Dec31; move out of recommended coding group. Medium3.5 remains deprecated, retires Apr30 2027; explicit label. Existing other chat choices remain supported. Lifecycle https://docs.mistral.ai/inference/model-lifecycle checked.
- OpenCode https://opencode.ai/docs/models and live https://models.dev/api.json checked: 84 active OpenCode +31 Go =115. Added 4+6, removed/deprecated 5+7, no name changes. Match feed exactly, without inferring provider availability from native retirement dates.
- Prior incidents: rule52 retired default outage requires proxy synchronization/default regression; Nov23 refresh caught bundled Codex CLI incompatibility and premature archive. Keep task active through release.

## Checklist / acceptance
- [x] Audit supported agents, consumers and authoritative sources; record unchanged/deferred choices.
- [ ] Apply source-backed additions/removals/labels to shared catalog and affected proxy metadata.
- [ ] Update focused catalog, retired-model and consumer contract coverage.
- [ ] Run shared lint/typecheck/tests/build and focused API/web contracts.
- [ ] Independent completion, test, constitution/docs reviews; address all findings.
- [ ] Draft PR -> ready, full CI and best-effort CodeRabbit.
- [ ] Staging deploy and live catalog verification; release lease.
- [ ] Green CI, resolved reviews, merge and production smoke; SAM completion.
