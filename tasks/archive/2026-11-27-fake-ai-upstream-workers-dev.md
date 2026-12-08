# Fake AI upstream on staging via a workers.dev Worker

Task 01M8EC89ZN067Z40863FPAFKWR (coordinator 01M7XCE59V5X0WTNF1X3NFZP5J). Follows #3009 (self-hosted VM
half), #3015 (Cloudflare spending limits) and the unmerged spike branch `sam/fake-ai-upstream-staging-spike`.
Supersedes `tasks/backlog/2026-11-25-fake-ai-upstream-staging-gateway.md`.

## Problem

Self-hosted Cloudflare installs price monthly AI spend from AI Gateway logs, so the in-process fake from
#3009 cannot prove the dollar cap there. Calls must travel through the real gateway to a fake upstream.
The spike's upstream (`api.sammy.party/ai/_test-upstream`) sits in the protected zone and was challenged.
Decision (Raphaël, 2026-11-27): host the fake as a tiny staging-only Worker on its own workers.dev address,
gated by a fixed non-secret header, created only by the staging pipeline.

## Research findings

- Staging account workers.dev subdomain: `simple-agent-manager-staging`. Gateways `sam` and `sam2`, both
  authenticated. Custom provider `sam-test-upstream` exists, `enable: false`, base_url in the zone.
- CF custom provider API: create (POST), get, list, delete. No documented update, so ensure = keep when
  equal, else delete and recreate. `headers` field: extra headers the gateway sends to the provider, so the
  gating header lives on the provider config, not in the proxy.
- The agent CF_TOKEN can authenticate gateway calls (`cf-aig-authorization`) and read the account, but
  cannot write custom providers. The pipeline token can (spike, 2026-11-25).
- `resolveAiTestUpstream` returns null where a gateway exists (`hasLocalAiCostMetering`). Its `fetch`
  seam is the single place to reroute faked calls to `custom-<slug>`.
- Faked Anthropic calls carry no auth headers (`testUpstreamAnthropicAuth`), so gateway mode must add
  `cf-aig-authorization` (the same token real calls use) and nothing else secret.
- Admission (#3015): gateway total (hourly cron, KV) + local estimate since asOf, against
  min(user cap, admin ceiling). If the gateway logs $0 for the custom provider, the cron resets spend.

## Checklist

- [x] Move canned responses into `packages/ai-proxy` (shared by API in-process fake and the Worker)
- [x] Fake Worker handler: POST only, gate header else 404, JSON+SSE Anthropic/OpenAI, cost from header/query, never fetches
- [x] Deploy script: staging-only guard (refuses production), wrangler deploy on workers.dev with no route, ensure custom provider (base_url + gate header + enable)
- [x] One workflow step calling the script, CF_API_TOKEN straight to wrangler/CF API, no new secrets
- [x] Guard tests: production refused by script, production-shaped Env never routes to fake
- [x] Spike: one gateway call, read logs: tokens, cost, metadata.userId
- [x] If cost returned: gateway routing in `resolveAiTestUpstream` behind existing gates + allowlist; Worker vars on staging stacks only
- [x] Tests: non-allowlisted user reaches real upstream; production Env never routes
- [x] Staging proof (spanned the 07:30Z hourly cron): $1 ceiling, $0.40 calls, refusal on 3rd/4th call via cron/estimate path, admin usage page, switch off
- [x] Docs: configuration reference (the self-host README is not touched: the gateway fake is staging-only, and the VM-box text there is unchanged)

## Spike results (2026-11-27/28)

- Deploy Staging run 46000638394 (head 6de3d30): step "Deploy staging fake AI upstream" published
  `sam-fake-ai-staging` on workers.dev, smoke 404 ungated / 200 gated, replaced the spike provider
  `sam-test-upstream` (now workers.dev URL, enabled, gating header in `headers`), gateway smoke 200.
  So the gateway adds the provider's header and does not forward `cf-aig-authorization`. The run's
  only failure was the runner Health Check (WAF item); API at 100%.
- Direct calls through gateway `sam`, read from the logs API (2026-11-28 06:19-06:21Z):
  - no `cf-aig-custom-cost`: tokens 10/15998 and `metadata.userId` logged, **cost $0**;
  - with `cf-aig-custom-cost` at catalog per-token prices: Anthropic JSON $0.40, Anthropic SSE
    $0.40, OpenAI chat SSE $0.40, each with `metadata.userId`;
  - an identical repeat was a gateway **cache hit at $0**, so faked calls now send
    `cf-aig-skip-cache: true`.
- Reported on `feature.selfhost-landing` (seq 528).
- The step fails the staging deploy on error (deploy-safety forbids `continue-on-error` in the
  deploy workflow). The API vars are written by the config sync before it, so a failed step leaves
  allowlisted calls failing at the gateway with no real key spent (documented in the config reference).

## Acceptance criteria

- [x] Fake Worker exists only on staging workers.dev, created by the pipeline
- [x] Spike result reported to coordinator
- [x] Live proof or recorded decision to drop

## Live proof (2026-11-28 06:53-07:33Z, staging)

- Admin ceiling $1, `testUpstreamCostPerCallCents=40`, secondary test user allowlisted (the primary
  user's Claude runs on a pinned own credential, so it never reaches the proxy). Instant Claude Code
  session, `agent_provider_mode=sam-proxy`, credential `platform_proxy:anthropic`.
- First prompt: 3 fake calls, gateway logs 3 x `custom-sam-test-upstream` $0.40 = $1.20,
  `metadata.userId` set; reply is the canned text.
- Second prompt: 4th call refused before leaving the Worker, chat shows `API Error: Request rejected
(429) · Administrator monthly AI spending limit reached`; no new gateway log.
- Settings > Usage: $1.20 / $1.00 (administrator limit). Admin > Analytics AI Usage shows the calls.
- Before 07:30Z no KV total (refusal from the estimate); after the cron, KV `costUsd 1.200015` from
  gateway logs and the budget API still reports exceeded.
- Switched off: allowlist [], ceiling 0, test user's daily limits null, temporary profile deleted,
  both test workspaces deleted, lease released.

## Reconciliation (2026-11-30 weekly queue hygiene)

Merged as #3021 on 2026-11-28 (main); staging verification recorded above. Archived from tasks/active/; 0 stale unchecked item(s) checked off on that evidence.
