# Refresh supported agent model catalog (2026-12-07)

## Request / preflight

Recurring /do maintenance, explicitly authorized through green CI, merge and production smoke. Existing SAM workspace and output branch `sam/weekly-model-catalog-update-5df19d`; task stays on branch (main protection rejects task-only pushes per previous refresh). Preserve unrelated `.codex/config.toml` edit.

Classes: external-api-change, cross-component-change, public-surface-change. Curated provider model data; no new API, defaults, auth, runtime installs or UI implementation. Constitution X/XI: source-backed data, no operational settings added. Context7 unavailable; live official sources consulted before implementation.

## Research and impact

- Seven agents in `packages/shared/src/agents.ts:AGENT_TYPE_VALUES`; six static catalogs, Amp harness-managed.
- `model-catalog.ts:getModelGroupsForAgent` -> API `services/model-catalog.ts:getModelCatalogForAgent` -> `routes/model-catalog.ts` -> web `components/ModelSelect.tsx`. Non-OpenCode catalogs static; OpenCode defaults to https://models.dev/api.json, provider IDs `opencode`/`opencode-go`, excludes deprecated records; static fallback must preserve active ID/name pairs. Existing custom-ID support unchanged.
- Claude overview https://platform.claude.com/docs/en/models/overview and https://platform.claude.com/docs/en/about-claude/model-deprecations checked Dec 7: Sonnet 4.5 retired Nov 30; remove picker and proxy entry, add retired regression. Opus 4.5 deprecated Nov 23, retires Jan 22 2027; retain with explicit label in both catalogs. Other public models unchanged; restricted Mythos excluded. https://code.claude.com/docs/en/model-config verifies existing 1M selectors.
- Official Codex models redirect to https://learn.chatgpt.com/docs/models: GPT-5.6 Sol/Terra removed from most pickers Dec 2; auto-migration Dec 23. Retain for API access/exceptions but label retiring. https://developers.openai.com/api/docs/deprecations checked. GPT-6.2 current but SAM manifest remains CLI0.160.0/ACP2.1.1; previous real prompt probe failed this pair. Existing follow-up `tasks/backlog/2026-11-23-codex-gpt62-runtime-compatibility.md` owns coordinated runtime upgrade; do not expose incompatible choices.
- Gemini https://aistudio.google.com/docs/models and https://aistudio.google.com/docs/deprecations: Argon deprecated, routes to Carbon Dec 15. Gemini2.5 Pro/Flash now route to3.8/3.5 Flash-Lite since Dec1; preserve useful aliases with current labels. Flash-Lite remains available to existing users. No audio/image/live-only models added to coding agent.
- Antigravity https://antigravity.google/docs/models/ , /docs/cli/acp/ and /docs/changelog/ checked. SAM still pins standalone ACP1.4.5, whose five Gemini options were verified in Nov5/Nov16 audits; current native CLI's broader account-dependent list does not justify expanding old standalone server. Preserve IDs.
- Mistral https://docs.mistral.ai/models , https://docs.mistral.ai/models/zai-glm-5-4 verifies GA ID `zai-glm-5-4`, chat + function calling. https://docs.mistral.ai/vibe/code/cli/configuration supports raw model IDs; SAM `vibe_config.go:generateVibeConfig` dynamically registers them. Add GLM5.4. Codestral deprecated Nov30, retires Dec31; move out of recommended coding group. Medium3.5 remains deprecated, retires Apr30 2027; explicit label. Existing other chat choices remain supported. Lifecycle https://docs.mistral.ai/inference/model-lifecycle checked.
- OpenCode https://opencode.ai/docs/models and live https://models.dev/api.json checked: 84 active OpenCode +30 Go =114. Added 4+6, removed/deprecated 5+8, no name changes. Match feed exactly, without inferring provider availability from native retirement dates.
- Prior incidents: rule52 retired default outage requires proxy synchronization/default regression; Nov23 refresh caught bundled Codex CLI incompatibility and premature archive. Keep task active through release.

## Checklist / acceptance

- [x] Audit supported agents, consumers and authoritative sources; record unchanged/deferred choices.
- [x] Apply source-backed additions/removals/labels to shared catalog and affected proxy metadata.
- [x] Update focused catalog, retired-model and consumer contract coverage.
- [x] Run shared lint/typecheck/tests/build and focused API/web contracts.
- [x] Independent completion, test, constitution/docs reviews; address all findings.
- [x] Draft PR -> ready, full CI and best-effort CodeRabbit.
- [x] Staging deploy and live catalog verification; release lease.
- [x] Green CI, resolved reviews, merge and production smoke; SAM completion.

## Validation / reviews

Shared1000 tests in53 files pass; API catalog12 in2 files; web ModelSelect4; marketing66 in9 files. Shared and marketing lint/typecheck/build pass; touched API test lint passes; agent-install-manifest validates all7 agents. Two stale alternative-provider expectations corrected (removed free models and Step5 GA name).
Independent local completion/test review PASS (69 shared focused +12 API independently rerun); constitution/docs review PASS; both verified114 exact OpenCode pairs. Low task-path correction addressed. No pending local reviewers.
PR3054 ready09:21UTC; CodeRabbit label requested at readiness, request run47789072518 startup_failure and bot comment explicitly Review skipped/Bot user detected. No re-trigger; best-effort wait ended per rule25. GitHub Codex review in progress. Staging reserved with47789076216; deployment47789215610 in progress. Production baseline47765656319 blocked by R2 backend preflightHTTP401.

## Final snapshot and staging evidence

At09:43UTC models.dev removed `opencode-go/hy3` during this run. Re-fetched primary feed and removed that entry too; final snapshot114 active ID/name pairs,10 additions and13 removals versus main. Both local reviewers independently rechecked the delta and exact114-pair equality: PASS. Shared1000 and API12 tests pass again; shared lint/typecheck/build pass. Snapshot frozen for this candidate to avoid chasing ongoing upstream churn.

Staging deployment47789215610 on e96717f published API/web and completed container rollout. Stored smoke token returned401; documented workload-identity sign-in succeeded. All7live catalog endpoints passed (Claude16, Codex12, Vibe12, Gemini15, Antigravity5, OpenCode114 dynamic/cache, Amp0). Dashboard/projects/settings/profile navigation passed at1280x800 and375x667. Actual profile selector checks cover the new Mistral/OpenCode IDs and Claude/Gemini/Codex retirement labels. No profiles saved and no compute provisioned. The final hy3 static-fallback removal is covered locally and matches live114 dynamic feed; deployment of this final candidate remains a release gate.

Health Check in normal staging workflow still pending at09:47UTC. Known existing Cloudflare bot-protection issue is tracked by PR3014 and inbox task01M86G5HPXQFHMAVENVXWPBACV; production R2 expiry by inbox task01M8WPXVPHW0VEMP6P3K1GNFP2. Do not file duplicate asks or claim merged/shipped. Full CI on e96717f is green; final candidate CI follows this commit.

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3054 merged on 2026-12-08 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 2 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3054's description and comments, not re-run here.
