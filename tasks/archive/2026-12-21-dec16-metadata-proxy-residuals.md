# December16 metadata-proxy continuation

> **Archived 2026-12-28 (weekly reconciliation):** shipped in #3186 (`d4645fb4991d`, merged
> 2026-12-21, `main` CI green). #3155 and #3161 are closed, each with a comment that names #3186.
> The last box stays open because the update to the Idea was not checked.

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
- [x] Published #3186 on d186, then task-only validation head a75ac4f303e9deda6a2b96b2cebf5ee6771bd0be marked ready20:15 and CodeRabbit requested once through the trusted label. Ready/label runs50889435577/50889446051 ended startup_failure with bot-user skip: terminal no review, no retrigger/human waiver; later real findings remain binding. Codex exact head and Sonar report no findings.
- [x] Current a75 full ready CI50889434486 passed all jobs, including selfhost Docker; no findings. Current exact d186 staging deployment/full smoke/canonical noise and cleanup/release passed separately, recorded below.
- [x] Final candidate completion review passed A/B/C/E/F, D N/A, with no findings. Reviewed proof scope distinguishes Docker regression/celld isolation, current SDK15 tests and retained identical-component SDK VM runtime proof.
- [x] Final evidence-only head CI remains required before serial merge; actual merge/main CI and original supersession disposition are explicit future release gates.
- [ ] Verify actual merged-main CI, compare original residuals, post one supersession comment per original after checking duplicates, preserve history and update existing Idea. Production rollout remains separately owner approved.

## Current candidate staging and cleanup

Normal primary installation-service job `1c8c73798d7ae42f5350fd4a2d88c172` completed20:20:52 UTC for source `d186c2e77b13babfadd6fc206db54fac1c1f7ffe`. Two normal monitor expiries were followed with fresh tokens on the same job; no repeat deployment. Independent Cloudflare deployment `75cf548c-0c39-4528-8761-91740a2d9256`, version `e1f9cc9f-6b34-4fd0-9ae0-518863610dbc`, serves exact source100% and expected agent release `b2f199186ef94fd7b686b1b720cb4ba4a868b2c3`. The a75 validation delta changes only this task record.

Standard full Playwright smoke:12 passes/one named opt-in admin performance skip. Preflight session revocation/absence passed; successful browser fixture teardown signs out every owned login and checks the original cookie against the server. Post-smoke D1 inventory found zero non-deleted nodes on both installations. No new VM was created. Normal staging release completed20:24:57 UTC, after all live checks and own cleanup: holder none, queue empty.

Canonical noise exited zero with unchanged24-hour window/threshold10 and no significant persisted D1 repeated errors or severity mismatches. Workers telemetry remains unavailable with403, an explicit coverage gap. Prior generic browser AUTH503 failures and noiseFAIL18 remain historical failures; absence from the current window does not establish a fix for the unresolved historical root503. All current receipts are in [Library evidence](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/library?preview=01MAD3DAS8SMZM4081AGFJVFJ7). Production was not deployed and remains separately owner approved.

CI selfhost coverage:19 files/289 passes plus isolated egress-fence69 passes. Its metadata-proxy-named live test proves native-canary isolation in pinned celld; SDK exchange/runtime proof comes from the current15 handler/SDK tests and independently reviewed identical-component VM receipt. No new production-image identity or real-cloud STS token claim.
