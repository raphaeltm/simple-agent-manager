# Agent model catalog refresh — 2026-11-30

## Preflight and scope
Recurring /do authorizes implementation, green PR merge, production smoke. Existing managed branch `sam/weekly-model-catalog-update-b37d56` is isolated; preserve unrelated `.codex/config.toml`. Previous refresh records protected-main rejection of task-only pushes, so keep task on output branch.
Classification: external-api-change, business-logic-change. Provider IDs are protocol data under Constitution X/XI; no new dependencies, defaults, configuration, credentials, schema or UI implementation.

## Research and sources (fetched Nov 30)
- `agents.ts`: seven agents; six hardcoded catalogs. Amp selects through harness.
- Claude https://platform.claude.com/docs/en/models/overview and https://platform.claude.com/docs/en/about-claude/model-deprecations: latest unchanged; Sonnet 4.5 tentative retirement is today, but the live table still says Deprecated (functional): retain native picker retirement label and proxy registry until status becomes Retired. Opus 4.5 deprecated Nov 23, retires Jan 22 2027: label retained choice. https://code.claude.com/docs/en/model-config checked.
- Codex https://developers.openai.com/codex/models and https://developers.openai.com/api/docs/models: GPT-6.2 Astra/Sol exist, but SAM manifest STILL pins CLI 0.160.0/ACP 2.1.1. Nov 23 actual prompt probe rejected these models on pinned CLI. Preserve current catalog; coordinated upgrade already tracked in `tasks/backlog/2026-11-23-codex-gpt62-runtime-compatibility.md`. Existing legacy sign-in labels match docs.
- Gemini https://aistudio.google.com/docs/models and https://aistudio.google.com/docs/deprecations: four Gemini 4 choices and legacy routing labels match; Dec 1 rerouting still future. No change justified.
- Antigravity https://antigravity.google/docs/models and https://antigravity.google/docs/cli/acp: native `agy acp` differs from SAM's pinned standalone ACP 1.4.5. Preserve five API-key options verified by Nov 5 integration and Nov 16/23 refreshes; no extrapolation from native CLI models.
- Vibe https://docs.mistral.ai/models and https://docs.mistral.ai/vibe/code/cli/configuration: existing tool-capable IDs and deprecated Medium label match. SAM `generateVibeConfig` registers raw IDs. No change justified.
- OpenCode configured default https://models.dev/api.json fetched; SHA256 `c102bfedab1f95db382910553e91b161d340d91c4117237999c3b59d04f76702`. Active usable opencode84/go31 records: add Seaglass Alpha Free and Kimi K3.1 Pro (OpenCode), HungerG Free (Go); remove Qwen4 Max Free, Kimi K2.6/K2.5 (OpenCode), MiMo V2.5/Pro (Go). No renames. https://models.opencode.ai/providers/opencode searched. Preserve existing order to avoid unrelated churn.

## Impact and lessons
`model-catalog.ts:getModelGroupsForAgent` -> API `services/model-catalog.ts:getModelCatalogForAgent` -> `routes/model-catalog.ts` -> web `ModelSelect.tsx`. Only OpenCode fetches configured models.dev opencode/opencode-go/cache; on failure returns static fallback. Other agents static. Shared registry derives proxy allowlist. No added I/O on selectors; custom IDs remain accepted. Rule52 requires checking both canonical lists and defaults; current live state, rather than tentative date alone, determines retirement pruning. Nov23 runtime probe prevents advertising incompatible native choices. Marketing integration-data audit included.

## Checklist
- [x] Audit supported agents, consumers and authoritative sources.
- [x] Apply justified catalog and registry changes.
- [x] Update focused catalog, retirement, consumer contracts.
- [x] Shared lint/typecheck/test/build and relevant API/web checks.
- [x] Local completion, test, constitution/docs reviews.
- [x] Draft PR then ready, green CI, best-effort CodeRabbit.
- [ ] Staging deploy/live checks and lease release.
- [ ] Merge, production deploy/basic smoke, completion report.

Web research/extraction cost: $0.044 via Composio.

## Local validation and review
Shared lint/typecheck/build pass; full shared suite 1000/1000 in 53 files, API service/route 11/11, web ModelSelect4/4. Independent completion/test and constitution/docs reviewers PASS; source snapshot equality115/115 confirmed by both. Public marketing data unaffected. No release gates claimed complete. PR #3027 ready; CodeRabbit label requested09:20UTC; staging reservation46389526349 succeeded.

## Live verification (runtime cebbe71b1)
CI46389508774 attempt2 green; only first attempt failed PR evidence wording, corrected to exact official-documentation wording. Staging browser verification passed on deployed API/web: native Sonnet absence verified for the initial candidate (superseded below), Opus retirement label exact, cached OpenCode115 models. Failed browser OpenCode catalog read intentionally to exercise actual bundled static fallback; selected HungerG Free, Seaglass Alpha Free, Kimi K3.1 Pro at1280x800 and375x667. Dashboard/projects/settings navigation passed, no page errors, no saved mutations. Eight screenshots reviewed for wrapping/clipping/overflow/readability; no visual issue found. Workflow46389724064 attempt1 failed on Cloudflare rollout API500; attempt2 completed every rollout but timed out waiting for API readiness. Fresh Cloudflare reads confirm completed rollouts and current `/health` returns healthy200; one further failed-job retry is running. Hold lease until workflow complete. Auth used workload identity after ambient smoke token401. CodeRabbit trusted request failed401; best-effort gate ended; GitHub Codex no findings.

## Release checkpoint
Implementation and local completion review are complete; this archived record captures the reviewed candidate. PR #3027 and `.do-state.md` track remaining staging workflow/release, final evidence-commit CI, merge and production smoke gates. Do not interpret archive placement as release completion. Screenshots: [desktop Claude](../evidence/2026-11-30-model-catalog/claude-desktop.jpg), [mobile Claude](../evidence/2026-11-30-model-catalog/claude-mobile.jpg), and HungerG/Seaglass/Kimi screenshots in the same directory.

## Review correction
GitHub Codex finding4737470473 correctly distinguished the tentative Nov30 retirement date from the current Deprecated state. Rechecked official lifecycle table at09:58UTC: still Deprecated, which docs define as functional. Restored native Sonnet4.5 with its existing retirement label and restored the proxy registry entry unchanged from main; regression/consumer tests assert retention. Initial staged Sonnet-absence evidence is superseded and must be refreshed before merge. OpenCode snapshot115/115 and Opuslabel remain valid.
