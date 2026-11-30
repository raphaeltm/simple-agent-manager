# Agent model catalog refresh — 2026-11-30

## Preflight and scope
Recurring /do authorizes implementation, green PR merge, production smoke. Existing managed branch `sam/weekly-model-catalog-update-b37d56` is isolated; preserve unrelated `.codex/config.toml`. Previous refresh records protected-main rejection of task-only pushes, so keep task on output branch.
Classification: external-api-change, business-logic-change. Provider IDs are protocol data under Constitution X/XI; no new dependencies, defaults, configuration, credentials, schema or UI implementation.

## Research and sources (fetched Nov 30)
- `agents.ts`: seven agents; six hardcoded catalogs. Amp selects through harness.
- Claude https://platform.claude.com/docs/en/models/overview and https://platform.claude.com/docs/en/about-claude/model-deprecations: latest unchanged; Sonnet 4.5 retires today, remove from native picker AND proxy registry. Opus 4.5 deprecated Nov 23, retires Jan 22 2027: label retained choice. https://code.claude.com/docs/en/model-config checked.
- Codex https://developers.openai.com/codex/models and https://developers.openai.com/api/docs/models: GPT-6.2 Astra/Sol exist, but SAM manifest STILL pins CLI 0.160.0/ACP 2.1.1. Nov 23 actual prompt probe rejected these models on pinned CLI. Preserve current catalog; coordinated upgrade already tracked in `tasks/backlog/2026-11-23-codex-gpt62-runtime-compatibility.md`. Existing legacy sign-in labels match docs.
- Gemini https://aistudio.google.com/docs/models and https://aistudio.google.com/docs/deprecations: four Gemini 4 choices and legacy routing labels match; Dec 1 rerouting still future. No change justified.
- Antigravity https://antigravity.google/docs/models and https://antigravity.google/docs/cli/acp: native `agy acp` differs from SAM's pinned standalone ACP 1.4.5. Preserve five API-key options verified by Nov 5 integration and Nov 16/23 refreshes; no extrapolation from native CLI models.
- Vibe https://docs.mistral.ai/models and https://docs.mistral.ai/vibe/code/cli/configuration: existing tool-capable IDs and deprecated Medium label match. SAM `generateVibeConfig` registers raw IDs. No change justified.
- OpenCode configured default https://models.dev/api.json fetched; SHA256 `c102bfedab1f95db382910553e91b161d340d91c4117237999c3b59d04f76702`. Active usable opencode84/go31 records: add Seaglass Alpha Free and Kimi K3.1 Pro (OpenCode), HungerG Free (Go); remove Qwen4 Max Free, Kimi K2.6/K2.5 (OpenCode), MiMo V2.5/Pro (Go). No renames. https://models.opencode.ai/providers/opencode searched. Preserve existing order to avoid unrelated churn.

## Impact and lessons
`model-catalog.ts:getModelGroupsForAgent` -> API `services/model-catalog.ts:getModelCatalogForAgent` -> `routes/model-catalog.ts` -> web `ModelSelect.tsx`. Only OpenCode fetches configured models.dev opencode/opencode-go/cache; on failure returns static fallback. Other agents static. Shared registry derives proxy allowlist. No added I/O on selectors; custom IDs remain accepted. Rule52 retired-default incident requires checking default registration and retired regression guard. Nov23 runtime probe prevents advertising incompatible native choices. Marketing integration-data audit included.

## Checklist
- [x] Audit supported agents, consumers and authoritative sources.
- [ ] Apply justified catalog and registry changes.
- [ ] Update focused catalog, retirement, consumer contracts.
- [ ] Shared lint/typecheck/test/build and relevant API/web checks.
- [ ] Local completion, test, constitution/docs reviews.
- [ ] Draft PR then ready, green CI, best-effort CodeRabbit.
- [ ] Staging deploy/live checks and lease release.
- [ ] Merge, production deploy/basic smoke, completion report.

Web research/extraction cost: $0.048 via Composio.
