# Refresh supported agent model catalog (2026-12-28)

## Scope and preflight

Recurring maintenance authorized through merge of a green PR. Existing assigned output branch; preserve unrelated `.codex/config.toml`. Classes: external-api-change, cross-component-change, public-surface-change. Data-only update; behavioral tests suffice, no state transitions or concurrency changes. Constitution X/XI: provider identifiers use the existing registry; no new dependencies, configuration or defaults.

Seven agents in `packages/shared/src/agents.ts`; six static catalogs, Amp harness-managed. Trace: shared `getModelGroupsForAgent` -> API service `getModelCatalogForAgent` -> route `modelCatalogRoutes` -> web `ModelSelect`; the browser also uses the shared fallback. OpenCode reads `MODEL_CATALOG_SOURCE_URL`, default https://models.dev/api.json, providers opencode/opencode-go, excluding deprecated entries.

## Sources checked

- Claude: https://platform.claude.com/docs/en/models/overview , https://platform.claude.com/docs/en/about-claude/model-deprecations , https://code.claude.com/docs/en/model-config . Latest public models already present; preserve existing Opus 4.5 retirement label and documented context selectors.
- Codex: https://developers.openai.com/codex/models redirects to https://learn.chatgpt.com/docs/models ; https://help.openai.com/en/articles/9624314-model-release-notes confirms December 23 retirement for most ChatGPT sign-ins, API access unaffected, Daybreak Blue and UAE exceptions. Keep Sol/Terra as explicitly limited legacy choices, Luna remains available.
- Gemini: https://ai.google.dev/gemini-api/docs/models , https://aistudio.google.com/docs/models/gemini-helium . Native Helium stays excluded pending existing compatibility task below; gateway availability independently verified.
- Antigravity: https://antigravity.google/docs/models/ , https://antigravity.google/docs/acp . Preserve pinned standalone ACP 1.4.5's verified options; CLI/account offerings do not imply SAM-client availability.
- Mistral: https://docs.mistral.ai/models , https://docs.mistral.ai/inference/model-lifecycle . Codestral retirement December 31 and Medium April 30 labels retained. Native Mistral 5 remains in existing compatibility follow-up.
- OpenCode: https://opencode.ai/docs/models/ and live https://models.dev/api.json (ignored local snapshot `.tmp/model-catalog/models-dev-2026-12-28.json`). Seven additions, two removals, two Hy4.1 display-name changes, 130 active entries. Preserve existing ordering to avoid unrelated churn.

Native additions deferred explicitly to [compatibility follow-up](../backlog/2026-12-21-native-model-harness-compatibility.md), based on failed real pinned-harness probes. Rule 52 retired-default incident reviewed. No Claude/Codex ID or pricing changes, so platform registry stays unchanged; cross-registry invariant tested. No HTTP shape or UI layout changes. No public docs enumerate this fallback snapshot.

## Checklist and acceptance

- [x] Audit supported agents and consumers against primary sources.
- [x] Refresh OpenCode ID/name pairs and Codex availability labels; preserve compatibility exclusions.
- [x] Update shared and API failure-fallback expectations for additions/removals/renames.
- [x] Shared test suite (1044), lint/typecheck/build and focused API contracts (12) pass.
- [x] Independent completion, test, constitution and documentation review: PASS A-F for implementation, exact 130 feed pairs; no findings.
- [x] Staging deploy and live checks: deployment2bb788db134bb9a46fdab651e2c2abbb completed09:16:15UTC on2abcdea32; smoke12pass/1intentional performance skip. All seven catalog endpoints and actual profile picker desktop/mobile pass. Scratch projects and sessions cleaned.
- [ ] Final bookkeeping head staging deployment and annotated Library MP4.
- [ ] Green CI, CodeRabbit request/outcome, merge and main CI monitoring.

Production does not deploy on merge. Owner approves installation updates; do not dispatch production workflows.

## Review and validation

CodeRabbit requested via trusted workflow52263058755 at09:08:53UTC; succeeded and review6528247242 APPROVED, no inline findings. Web ModelSelect tests4pass. First live probe lacked a settled page/usable label locator; bounded follow-up selected the agent by its real option value and passed at1280/375. No product code workaround. New OpenCode entries and Codex availability labels verified through real authenticated staging requests. Final head changes only this task record; redeploying it for exact-head evidence. CI and merge gates remain pending explicitly.
