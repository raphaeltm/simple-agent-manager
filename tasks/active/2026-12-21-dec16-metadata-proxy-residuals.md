# December16 metadata-proxy continuation

Continue the existing 17-original dependency cohort. #3151 is finalized via merged #3185 (`3d4d3400b7776cdf5541900aefda9d9003985d35`) and successful exact main CI/CodSpeed. Cohort progress is 14/17; originals #3155/#3161 and #3156 remain closed without merge after the history restart. Preserve their branches/history.

## Research and preflight

Classes: external-api-change, security-sensitive-change, infra-change. Current main still pins gaxios 7.3.1 and google-auth-library 10.9.1 in the isolated metadata-proxy manifest/lock. Retained original #3155 (`7481d75adc3c9ba3e57382ef6359317d7fb8f0ba`) coherently implements both #3155 and #3161. Split originals failed TS2322 because their separate Gaxios private classes have different major versions; port the coherent pair only.

Official documentation/metadata: [gaxios 8.4.0 registry manifest](https://registry.npmjs.org/gaxios/8.4.0), [google-auth-library 11.4.0 registry manifest](https://registry.npmjs.org/google-auth-library/11.4.0), read December21 before implementation. Both require Node >=22; auth11 requires gaxios ^8.3.1. The unchanged Dockerfile pins Node22 with digest e9f565d3. Versioned raw GitHub manifest URLs returned404; connector extraction of auth metadata failed, then direct public npm registry metadata confirmed the exact versions, engines and dependency relation. Connector charge was zero.

Data trace: `metadata-proxy/server.ts:metadataServer` authenticates secret path/peer UID and rejects caller resource/scope overrides → `token.ts:tokenSource` → actual official Gaxios metadata transport → `StsCredentials.exchangeToken` with fixed access boundary → bounded, cached downscoped response. Preserve redirect/size/per-attempt timeout, bounded SDK retry behavior, no source-token fallback, node VM boundary and all defaults. No new public contract, configuration, cloud credential or self-hoster prerequisite; task/PR evidence is sufficient documentation for this dependency-only change.

Fresh reconciliation: 449 associations over nine exhausted pages, 12 active peers, only protected PRs3173/3175/3176 open; no competing cohort work. Originals3155/3161 retain heads7481/af08, closed/unmerged, comments/reviews/threads pages exhausted with no findings. The active task owns both originals. No absence-based takeover or implementation fanout.

Prior targeted component receipt includes actual Node22.23.5/UID65532 VM runtime, official STS over synthetic loopback upstreams, 15 passes, fresh heartbeat/access and strict cleanup/release. Historical generic browser AUTH503 failures and noise18 remain historical failures. Existing VM/SDK/capture budgets remain spent: independent applicability review must determine unchanged-component proof, without a new VM trial. Current candidate staging/full smoke/canonical24h10noise/cleanup remain separate gates; historical root503 unresolved, legacy Workers telemetry403 coverage gap preserved.

## Checklist

- [x] Reconcile current owners/associations, originals and predecessor actual merged-main CI; read production manual-release policy and relevant existing consumer/tests.
- [x] Current baseline 15 metadata tests and full selfhost TypeScript check passed. Ported only the manifest/lock; paired 15 tests and full selfhost TypeScript check passed. All six metadata-proxy files and SHA256 hashes match retained7481; no consumer, Dockerfile, pin, default or assertion changed.
- [x] Independent security/constitution, test-engineer and source/local completion reviews passed with zero findings. Security/test reviewers independently matched all six file hashes and accepted prior identical-component VM proof: only compose-go manifest/checksum differs in VM agent, with no changed PTY/upload/UID/Node/SDK contract. No repeated VM/SDK trial justified; current whole-candidate qualification remains separate.
- [x] Full root build19/19, lint23/23, typecheck38/38 and test41/41 passed with unchanged runners/defaults. API ran 19,302 passes/eight skips across 1,236 passing/four skipped files; other40 root tasks used matching cache. Full selfhost suite74 files/1,349 passes/six skips passed. Focused15/TSC before/after, formatting and evidence preflight passed. No assertion/timeout/worker/default changes.
- [ ] Publish draft replacement with accurate original links and evidence; mark ready/request CodeRabbit once when complete.
- [ ] Require all current-head CI and actual findings addressed, current staging/full smoke/noise plus cleanup/release, and final completion review before serial merge.
- [ ] Verify actual merged-main CI, compare original residuals, post one supersession comment per original after checking duplicates, preserve history and update existing Idea. Production rollout remains separately owner approved.
