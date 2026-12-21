# Supported agent model catalog audit and OpenCode refresh (2026-12-21)

## Request and final scope

Recurring `/do` maintenance authorized through green CI, merge and production smoke, subject to the verified active production takeover freeze. Use SAM checkout/output branch `sam/weekly-model-catalog-update-ae35c3`; preserve unrelated `.codex/config.toml` edit. Main is protected (prior refresh records rejected task-only pushes).

Audit every supported agent from code. Final runtime change refreshes only the independently verified OpenCode fallback. Do not advertise newly announced native models before real pinned-harness proof: live tests found provider/configuration blockers, now tracked in [native compatibility follow-up](../backlog/2026-12-21-native-model-harness-compatibility.md).

## Preflight, research and impact

Classes: external-api-change, cross-component-change, public-surface-change. Source-backed catalog data; no dependencies, operational settings, defaults or routing changes. Constitution X/XI: existing interfaces and provider-defined identifiers. Official primary sources used; Context7 unavailable.

Seven supported agents in `packages/shared/src/agents.ts:AGENT_TYPE_VALUES`; six static catalogs, Amp harness-managed. Data trace: `packages/shared/src/model-catalog.ts:getModelGroupsForAgent` -> `apps/api/src/services/model-catalog.ts:getModelCatalogForAgent` -> `apps/api/src/routes/model-catalog.ts:modelCatalogRoutes` -> `apps/web/src/components/ModelSelect.tsx:ModelSelect`. Browser uses shared fallback; OpenCode API prefers dynamic/cache models.dev (`MODEL_CATALOG_SOURCE_URL`, default https://models.dev/api.json), providers `opencode` and `opencode-go`, excluding deprecated records. No HTTP shape or custom-ID changes.

Primary sources checked December21:

- Claude https://platform.claude.com/docs/en/models/overview , https://platform.claude.com/docs/en/about-claude/model-deprecations , https://code.claude.com/docs/en/model-config . Public models already present. Restricted Mythos excluded. Opus4.5 retirement Jan22 2027 and Sonnet4.5 retired Nov30 already reflected. No native changes.
- Codex https://developers.openai.com/codex/models redirects to https://learn.chatgpt.com/docs/models ; https://developers.openai.com/api/docs/deprecations checked. GPT6.3 latest, existing models and Dec23 Sol/Terra notice retained. No justified additions.
- Gemini https://ai.google.dev/gemini-api/docs/models , https://aistudio.google.com/docs/models/gemini-helium , https://ai.google.dev/gemini-api/docs/deprecations . Stable `gemini-helium` is text/tool capable, but native addition DEFERRED to compatibility follow-up after real probe failed HTTP402 depleted credits. Existing Argon/older rerouting labels retained. Specialized audio/image/managed-agent models excluded.
- Antigravity https://antigravity.google/docs/models/ and https://antigravity.google/docs/acp . Native CLI offerings are account/client dependent. SAM pins standalone ACP1.4.5 (`packages/vm-agent/internal/acp/antigravity.go`); preserve its five verified Gemini options. Prior Dec7/Dec14 audits document this distinction.
- Mistral https://docs.mistral.ai/models , https://docs.mistral.ai/resources/release-notes , https://docs.mistral.ai/models/mistral-5-flash , https://docs.mistral.ai/models/mistral-5-nano , https://docs.mistral.ai/inference/model-lifecycle . December17 previews document raw version IDs `mistral-5-0-flash`/`mistral-5-0-nano`. Native additions DEFERRED to compatibility follow-up: real Vibe probe rejected requested config, fell back to its default and encountered invalid API key. Existing Codestral/Medium retirement labels remain accurate. Do not infer native compatibility from source IDs or raw config generation alone.
- OpenCode https://opencode.ai/docs/models and frozen https://models.dev/api.json snapshot (ignored `.tmp/model-catalog/models-dev-2026-12-21.json`):125 active ID/name pairs (93 OpenCode +32 Go), versus117 static. Add12, remove4, rename4 DeepSeek display names from source. Preserve upstream group names. No inferred gateway IDs; OpenCode's Helium entry is independently verified in this feed.

Rule52 retired-default outage reviewed. `PLATFORM_AI_MODELS` supports native Claude/Codex (+Workers AI), not Google/Mistral/OpenCode; no proxy/default/pricing changes. Existing cross-catalog invariant remains green. No public docs enumerate this changing fallback snapshot; historical recent-product notes remain accurate. No UI implementation/layout changes.

## Checklist / acceptance

- [x] Determine supported agents, map consumers and audit all six static catalogs against primary sources.
- [x] Match125 active OpenCode ID/name pairs exactly; preserve unsupported native choices outside picker and record source-backed follow-up.
- [x] Focused catalog/API fallback tests cover additions, removals and renames; new native exclusions are explicit regression controls.
- [x] Shared lint/typecheck/test/build and focused API/web contracts pass.
- [x] Final independent completion/test/constitution/docs reviews pass after native deferral.
- [x] Draft PR3183 -> ready; initial full CI50768700867 green; CodeRabbit requested/skipped; Codex no findings.
- [ ] Final-head CI green and all review feedback resolved.
- [ ] Final-candidate staging deploy, smoke and live catalog/selector checks pass; release lease.
- [ ] Owner lifts production freeze; reconcile authorized deployment path, merge green PR, production deployment/smoke and SAM completion.

## Validation and live findings

Initial source candidate f4d056c passed shared1003/53, API12, selector4; lint/typecheck/build, focused API lint and7-agent install manifest pass. New catalog expectations failed3 tests against old data. Independent completion/test A-F and constitution/docs/source reviews passed; both independently confirmed125 exact feed pairs. Initial full CI50768700867 green; CodeRabbit label requested09:20UTC and replied Review skipped/Bot user, trusted workflow startup failure; GitHub Codex review completed with zero findings. No retrigger.

Owned staging service deploy511223672a9a2a27e0fca8464a194165 completed09:31:43 on f4d056c. Normal smoke preflight succeeded, first test-run launch blocked by local unwritable default output directory (no tests executed); rerun with ignored `.tmp/` output passed12/13, one intentional opt-in performance skip,09:33:15. Real catalog endpoints all7 and desktop1280/mobile375 navigation passed; actual profile selectors accepted new OpenCode choices. Native candidates were then removed based on the bounded real-prompt evidence below, so final-candidate deployment remains required.

Gemini probe09:30 and Vibe probe09:33 used temporary artifacts project01MABZ02NSQSC1END94YN768SA, one Instant container at a time, maxTurns1/timeout3min. No credential values extracted. Gemini failed provider HTTP402 depleted prepaid credits, proving no successful prompt. Vibe rejected requested Flash config and used default model, then invalid key; no false successful-selected-model claim. Exact reproduction/IDs and acceptance live in the compatibility follow-up. Both sessions stopped with workspaceDeleted=true; subsequent workspace/node deletes404. Nano not retried against invalid credentials. No VM provisioned.

## Verified release hold

Production takeover owner `01M9R5S2AD655MDN47RRP0EBKX` keeps the Raphaël-approved no-main-merge/push/DeployProduction freeze active (maintenance.pr-shepherd865/867, reaffirmed881 at06Z). Direct GitHub confirms `deploy.yml` disabled_manually. Wait for owner "freeze lifted" and reconcile authorized post-takeover deployment path. Existing takeover Retry inbox covers human action; no duplicate ask. Routine recurring merge authorization remains valid after clearance.

Final candidate local results: shared1004/53; API12/2; selector4/1; shared lint/typecheck/build pass. Independent final runtime/source and completion/test reviews PASS; separate final bookkeeping review PASS. Temporary profiles and project deletion200; test resources fully cleaned.
