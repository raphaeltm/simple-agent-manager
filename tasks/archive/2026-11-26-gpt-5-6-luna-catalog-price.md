# gpt-5.6-luna catalog price is about 4x what AI Gateway charged

## Problem

`PLATFORM_AI_MODELS` (`packages/shared/src/constants/ai-services.ts`) prices `gpt-5.6-luna` at
$0.001 per 1K input tokens and $0.006 per 1K output tokens. Repricing the two staging AI Gateway
logs for this model (Nov 2026, gateway `sam`, user-attributed) with the catalog gave 4.02x what the
gateway charged: an 11,782-token-input call was logged at $0.0030 against a catalog estimate of
$0.0118, which implies roughly $0.00025 per 1K input tokens. `gpt-5.4-mini` matched within 1.19x.

The catalog price is the spend record for the monthly cap on self-host boxes (no gateway) and the
backstop estimate on gateway installs (`packages/ai-proxy/src/ai-cost-estimate.ts`), so an
overpriced model refuses users early near their cap.

## Context

Found while measuring catalog-versus-gateway divergence for the hosted spending-limit fix (task
01M8BMCD0B9HPZKMJ3VD1WN62Y). The sample is only two calls; cached-input tokens are not split out in
gateway logs, so verify against the provider's published price before changing anything.

## Acceptance Criteria

- [x] Price verified against OpenAI's live pricing page (rule 52); cite the source in the PR
- [x] `PLATFORM_AI_MODELS` corrected (input, output and cached-input rates); GPT-6 Luna checked too
- [x] Other catalog entries spot-checked against recent staging gateway logs; evidence below
- [x] `packages/shared` model-catalog and ai-model-registry tests still pass; corrected rates pinned
- [x] Proxy estimator regression coverage for cached/uncached usage and long-context boundary
- [x] Local completion, tests, constitution and documentation specialist review
- [ ] Deploy through freer staging service; one bounded SAM-mode Luna call if credential exists, reconcile estimate with gateway cost and record spend
- [ ] Resolve PR reviews, full CI and CodeRabbit request/wait; move task from backlog to archive in PR
- [ ] Merge and watch main CI; production only via owner-approved release, never Deploy Production

## Execution preflight (2026-12-22)

Classes: business-logic-change, cross-component-change, docs-sync-change. Reuse the
assigned SAM branch/workspace and this existing task. No cap policy/default changes.
Provider token charges are the billed entity; gateway totals remain authoritative.
`PLATFORM_AI_MODELS` -> `priceReportedUsage`/`priceModelUsageUsd` in
`packages/ai-proxy/src/ai-cost-pricing.ts` -> proxy usage recording and
`buildCostEstimateWrite` in `ai-cost-estimate.ts`. Only price metadata changes.
Existing shared typecheck/lint pass. New registry regression tests fail for both
Luna entries before correction. Constitution X/XI: provider-published price metadata
belongs in the existing catalog; no new dependencies, configuration or components.
Public docs contain no Luna price copies; keep source/date and evidence in this task/PR.

Sources verified live on 2026-12-22:
- https://developers.openai.com/api/docs/models/gpt-5.6-luna — per million input/cache/output $0.20/$0.02/$1.20.
- https://developers.openai.com/api/docs/models/gpt-6-luna — $0.10/$0.01/$0.50; long context above 272K doubles input/cache and multiplies output by 1.5.
- https://developers.openai.com/api/docs/deprecations — neither Luna model is retired.

Staging2 reservation accepted for 10:42:53Z; staging held until 10:47Z. Wake schedule
registered against chat session after the agent-session ID was rejected.

## Implementation validation

- Shared full suite: 1,013 tests / 53 files; proxy full suite: 222 tests / 14 files. Both packages lint/typecheck/build pass.
- New registry tests failed on old prices (2 failures / 55 passing), then passed after correction. Proxy regressions cover 11,782-input-token calls, cache reads and exact 272,000/272,001 boundary.
- Independent local specialist review: completion, tests, constitution and docs PASS; no code findings. Shared rebuilt before testing downstream imports.
- Original introduction predates the December history restart (root snapshot `1e9c7ba71` already has old rates); exact original implementation commit is not available in current main history. Published July launch rates persisted after subsequent provider repricing.

## Gateway spot check (2026-12-22)

Read staging gateways `sam` and `sam2`, newest first, through Nov 1: 600 and 433 rows fetched; reached the boundary/end without truncation. Exclude unsuccessful, gateway-cache-hit, zero-cost and `custom-*` synthetic upstream calls. Compare summed uncached list-price estimates to summed gateway costs, matching the backlog method. Provider cache tokens are not split in list logs, so ratios are diagnostic, not inferred rates.

| Model | Gateway | Calls | Catalog/gateway ratio |
| --- | --- | ---: | ---: |
| GPT-5.6 Luna | sam | 2 | old 4.018x; corrected 0.804x |
| GPT-5.4 mini | sam | 1 | 1.191x |
| Gemma 4 26B | sam / sam2 | 244 / 56 | 1.004x / 1.000x |
| DeepSeek V4.1 Flash | sam / sam2 | 47 / 22 | 1.454x / 1.195x |
| Claude Sonnet 5 | sam2 | 163 | 0.099x (aggregate list tokens omit Anthropic cache accounting) |

DeepSeek has 22 `sam` and one `sam2` individual estimates above1.5x (ranges1.535–11.936x and7.413x). Its current catalog input/cache/output rates match https://developers.cloudflare.com/workers-ai/models/deepseek-v4.1-flash-1017/ ($0.30/$0.006/$1.20 per million, checked Dec22). Do not alter correct base prices based on incomplete cache usage. Sonnet5 and exact detailed usage reconciliation are recorded below. Retired/unregistered IDs in historical logs are outside this active-catalog price correction; dotted Anthropic aliases are normalized before matching active IDs.

## After the next owner-approved release

Confirm the installed version includes this PR; inspect catalog rates for both Luna IDs. Make a short standard SAM-mode Luna request and reconcile its recorded estimate with provider input/output/cache usage and gateway cost (allow explicit differences for nonstandard tiers). Check that cap settings/defaults are unchanged. Existing historical spend is not repriced. Merge does not deploy production; never run Deploy Production.

### Detail reconciliation

Gateway log detail `usage_metadata` exposes cache counters absent from list rows. Applying the existing `priceReportedUsage` function to those counters gives:

- Luna: input11,739/output19/cache-write11,736 → **$0.0029574**, exactly gateway cost; input11,782/output69/cache-write11,779 → **$0.00302815**, exactly gateway cost. Thus the original~4x observation was stale5x prices moderated by1.25x cache-write charges. Added both samples as regression fixtures.
- All23 DeepSeek individual outliers above1.5x reconcile to1.00000005–1.00000184x using recorded cached-input counters and current catalog cache rates (floating neuron rounding only).
- Sonnet5 sampled input2/output472/cache-write32,555 → **$0.0861115**, exactly gateway cost. These sampled Luna/DeepSeek/Sonnet discrepancies reconcile with cache accounting. A subsequent normalized Anthropic-alias check found the Haiku correction below.

## Post-mortem

What broke: stale launch pricing inflated monthly-cap estimates. Root cause: externally published rates changed while catalog tuple stayed unchanged; Luna cache rates were absent. Original tuple predates current history root; no unsupported introducing-commit claim. Existing tests only checked general cost validity, not Luna rates. Class: stale billing metadata. Process fix: source/date citations plus fixed rate pins and consumer regression fixtures; existing rule52 remains the durable policy.


## Additional catalog divergence: Haiku 5.5

Normalizing the gateway alias `claude-haiku-5.5` to the registered `claude-haiku-5-5`
revealed another 26-call staging2 sample: old uncached catalog estimate $0.263474 /
gateway $0.078505945 = **3.356x**. The catalog deliberately used the expensive
long-prompt rate for every request. Reuse existing `longContextPricing` rather
than overpricing short requests.

Authoritative source checked live 2026-12-22:
https://platform.claude.com/docs/en/about-claude/pricing (Model pricing and Long context pricing).
Up to100,000 total input tokens: input/cache/output **$0.10/$0.01/$0.50 per million**;
over100,000: **$0.50/$0.05/$2.50**. The threshold includes fresh input, cache reads and
cache writes. Anthropic deprecations page checked the same date; Haiku5.5 remains active.
No model IDs/defaults change; `model-catalog.ts` contains no price metadata to sync.

- [x] Correct Haiku5.5 input/output/cache rates with a100K inclusive threshold.
- [x] Registry regression failed on old conservative metadata (1 failed/57 passed).
- [x] Proxy tests cover99,999/100,000/100,001 and both cache reads/writes crossing the threshold.
- [x] Re-run affected packages: shared1,014 tests/53 files, proxy231/14; lint/typecheck/build pass.
- [x] Incremental code/tests/constitution review PASS; source/date and detail reconciliation documented.
- [x] All26 Haiku calls reconcile exactly to gateway charges with corrected cache-aware pricing.

Other normalized active alias checked: Opus4.6 two calls match1.000x. Full pre-change
root validation and final changed-package verification are tracked separately in the PR.

Haiku detailed sample: input2/output13,076/cache-read21,502/cache-write2,692 prices to$0.00708972, exactly the gateway charge. All26 detailed samples match within floating precision.

Final incremental completion/tests/constitution/docs reviews PASS. Root Turbo lint/typecheck/test/build:87/87 tasks successful, API19,360 passing/8 skipped across1,240 passing/4 skipped files; Web5,670 passing/447files. Final affected-package reruns above include Haiku metadata and fixtures.
