# Supported agent model catalog refresh (2026-12-14)

## Request and preflight

Weekly `/do` maintenance, explicitly authorized through green CI, merge, production smoke and SAM completion. Use assigned output branch `sam/weekly-model-catalog-update-54051f` and SAM-provided workspace. Task stays on this branch: previous refresh documents protected-main rejection of task-only pushes. Preserve unrelated `.codex/config.toml` edit.

Classes: external-api-change, cross-component-change, public-surface-change. Source-backed catalog data only; no defaults, proxy routing, runtime installs or UI implementation changes. Constitution X/XI: retain existing interfaces and provider-defined identifiers; no operational settings added. Context7 unavailable; official sources and live models.dev checked before edits.

## Research and impact

Seven supported agents in `packages/shared/src/agents.ts:AGENT_TYPE_VALUES`: Claude Code, Codex, Gemini, Antigravity, Mistral Vibe, OpenCode, Amp. Six hardcoded catalogs; Amp remains harness-managed.

Data trace: shared `model-catalog.ts:getModelGroupsForAgent` -> API `services/model-catalog.ts:getModelCatalogForAgent` -> `routes/model-catalog.ts` -> web `components/ModelSelect.tsx`. API uses dynamic/cache OpenCode catalogs from `MODEL_CATALOG_SOURCE_URL`, default https://models.dev/api.json, providers `opencode` and `opencode-go`; deprecated entries excluded. Browser uses shared fallback. Profile labels and session model membership also consume shared entries. No HTTP shape or selector behavior changes.

Sources checked December 14:

- Claude: https://platform.claude.com/docs/en/models/overview , https://platform.claude.com/docs/en/about-claude/model-deprecations , https://code.claude.com/docs/en/model-config . Public Fable5.2/Opus5.5/Sonnet5.5/Haiku5.5 already present. Restricted Mythos stays excluded. Opus4.5 still deprecated until Jan22 2027; Sonnet4.5 retired Nov30. Native catalog already correct; remove deprecated gateway Sonnet only according to models.dev.
- Codex: https://developers.openai.com/codex/models redirects to ChatGPT Learn. Existing Sol/Terra retirement labels match Dec23 migration notice (exceptions/API users remain). GPT6.3 Astra already added by #3113 with native runtime upgrade. No newly justified native IDs or display changes.
- Gemini: https://ai.google.dev/gemini-api/docs/models and https://ai.google.dev/gemini-api/docs/deprecations . Current coding-capable Gemini4/3 IDs present. Argon Dec15 and Gemini2.5/3.7 routing labels accurate. Audio/live/image-only models excluded.
- Antigravity: https://antigravity.google/docs/models and https://antigravity.google/docs/acp . Third-party models only offered to named clients, not SAM. Existing pinned standalone ACP1.4.5 options retained, rather than importing account-dependent native CLI offerings. Prior Dec7 audit documents this boundary.
- Mistral: https://docs.mistral.ai/models , https://docs.mistral.ai/resources/release-notes . GLM5.4 and existing chat/tool models present. Codestral still deprecated until Dec31; Medium3.5 until Apr30 2027. No new coding-capable model justified.
- OpenCode: https://opencode.ai/docs/models and https://models.dev/api.json . Frozen live snapshot has117 active ID/name pairs, versus114 static: add7 (GPT6.3 Astra, Muse Ember1.1 Free in both providers, DeepSeek V4.1 Flash Ultra Fast, Flint1.1 Free, Amazon Ergo1.0, Qwen3.8 Omni Flash); remove4 (Claude Sonnet4.5, Flint40B Free, Tinsel Alpha Free, Seaglass Alpha Free). Names of retained entries unchanged. Source snapshot in ignored `.tmp/model-catalog/`. New prefixed gateway IDs belong only to OpenCode catalog, not native `PLATFORM_AI_MODELS`; existing cross-catalog invariant excludes OpenCode.

Prior lesson: rule52 retired default outage; no native/default IDs change. Dec7 refresh also demonstrates pinned-harness constraints and snapshots frozen against upstream churn.

## Checklist and acceptance criteria

- [x] Determine supported agents, map consumers, verify every hardcoded catalog against primary sources.
- [x] Match117 active OpenCode pairs and names exactly; preserve other catalogs and custom-ID handling.
- [x] Focused shared and API fallback contracts cover additions, removals and both providers.
- [x] Run shared lint/typecheck/test/build and focused consumer tests.
- [x] Local completion, tests and constitution/docs review; address findings.
- [ ] Draft PR -> ready; full CI, CodeRabbit request/wait, resolved reviews.
- [ ] Staging deploy and live catalog/selector verification; release lease.
- [ ] Merge green PR, monitor production deploy/smoke and complete SAM task.

## Local validation and review

Shared1004 tests/53 files, API catalog12/2, ModelSelect4/1 pass. Shared lint/typecheck/build and touched API test lint pass. New catalog count test failed on old114-entry data, passed after refresh. Independent completion/test review PASS (25 shared and12 API tests rerun; all A–F checks satisfied for implementation). Independent constitution/docs review PASS; exact117 ID/name/group equality confirmed by both. No findings or pending local reviewers. PR3129 opened as draft, review subscription717294bc-08cc-4d36-ba3d-2d7e31dfc13f.

## Release candidate

Ready09:24UTC on ec4d841, local reviews complete. CodeRabbit requested by label; trusted request workflow49253739467 startup_failure/no jobs and explicit Review skipped/auto reviews disabled. Best-effort step complete; GitHub Codex review completed with zero findings. PR Evidence initially failed because impact analysis omitted full repo paths; live PR body corrected. Remaining full CI and staging evidence will be maintained in PR3129, the durable release record.

Staging service job f5b145aacc40bdee450f0449ef19a391 deployed candidate ec4d841, held until10:24UTC. Build progressed through migration checks to Publishing SAM. Final branch commit moves only this task record; runtime artifact is identical. Completion validators approved implementation before archive; release checklist stays unchecked until gates finish in the PR.
