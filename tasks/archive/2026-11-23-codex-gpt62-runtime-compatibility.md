# Upgrade the patched Codex runtime for GPT-6.3 Astra compatibility

## Evidence
Weekly model-catalog audit (PR #2986) on 2026-11-23 found GPT-6.2 Sol works with CLI 0.171.0 but fails with stock CLI 0.160.0 using the same ChatGPT account: `model_not_found`, model not supported with ChatGPT account. The older CLI also warns that model metadata is missing. SAM's pinned runtime is based on CLI0.160.0 plus ACP2.1.1 with SAM-specific steering and code-mode patches. Adapter2.1.1 resolves `@openai/codex` ^0.159.1 internally unless explicitly overridden. Current upstream ACP2.9.0 depends on ^0.171.0.

## Work
- [x] Research upstream CLI/adapter upgrade while preserving SAM-specific runtime contracts.
- [x] Update coordinated manifest, installer, Instant image, sandbox and patched-runtime provenance/version checks.
- [x] Test both bundled SDK and companion CLI, stale/current combinations, real ChatGPT-sign-in prompts (the production auth mode available in this workspace) for GPT-6.2 Astra/Sol.
- [x] Add native Codex picker and platform proxy entries with published pricing and Responses-only tool support after runtime compatibility is proved.
- [x] Run /do review, staging and production release gates.

Sources: https://learn.chatgpt.com/docs/changelog , https://learn.chatgpt.com/docs/models , https://developers.openai.com/api/docs/models/gpt-6.2-astra , https://developers.openai.com/api/docs/models/gpt-6.2-sol , https://developers.openai.com/api/docs/guides/latest-model . OpenCode's own verified model IDs may be available independently of SAM's native Codex runtime.

## 2026-12-12 takeover

Superseded by GPT-6.3 Astra upgrade on `sam/codex-gpt63-astra-runtime`.
Preferred pair: CLI0.177.3 + ACP2.14.0. Preserve explicit negotiated MCP modes,
Never-policy human input, per-service URL completion and cancellation ownership.
Upstream steering fallback is already present; remove that backport.
Review build uses Rust1.99.1 (upstream toolchain), CI only.

Official model docs and December11 CLI changelog verify `gpt-6.3-astra`.
Pricing: $8/$40 input/output per million; >272K input $16/$60.
No default changes. Coordinated runtime pins shipped in production on 2026-12-12.

Upstream issue audit: ACP#880 cold resume resets model/effort/mode;
#882/#883 Node<22.15 startup failure; #847 child process shutdown;
#817 MCP per-tool config loss; #804 resume ignores MCP config; #761 child MCP.
CLI#67421 Windows Code Mode polling report (SAM target is Linux).
Investigate relevant regressions with local real-process tests before release.

### Additional acceptance criteria
- [x] Real GPT-6.3 Astra prompt with ChatGPT auth and ACP model selection.
- [x] Local real-process steering/form/URL/cancellation/MCP tests pass.
- [x] Review new upstream regressions; preserve model selection fail-closed.
- [x] Ask Raphaël via inbox about uncovered staging gaps and await answer before staging/merge.
- [x] Record immutable archive hash, licenses, provenance, image/installer verification.
- [x] Native and proxy catalogs contain verified models and published pricing, no default changes.
- [x] Specialist reviews, ready CI, CodeRabbit wait, merge and production smoke.

## Validation progress

PR: https://github.com/raphaeltm/simple-agent-manager/pull/3113 (merged).
Current review build: https://github.com/raphaeltm/simple-agent-manager/actions/runs/48971016358.
First Rust compile found a new input resolver struct conversion; SAM explicit MCP modes now
forward through it. CI artifact built successfully; candidate archive is153529257bytes, SHA256 be83db2b631211f5838d2cee1a855dca1272d2126a2e5cb7352b5f097a5a852c.

Workspace ChatGPT sign-in: upstream CLI0.177.3 real6.3 prompt returns exact
`SAM_GPT63_PROVIDER_OK`; rebased ACP2.14.0-sam-c3.1 selects6.3 via
`session/set_config_option`, completes `end_turn`, provider quota names6.3.
6.2Astra/Sol similarly pass. Unknown model rejected(-32602) before prompt.
Repeated successfully with CI patched CLI: exact SAM_GPT63_PATCHED_PROVIDER_OK, ACP coldresume6.3 model_usage,6.2Astra/Sol, unknown-model rejection.

Local Go real SessionHost steering and model-selection failclosed/startup/restart tests pass.
Shared67, pricing14, image-input50 tests and install-manifest validation pass.
Full adapter suite reconciliation:3156pass40skip across3196collected after rerunning the
four affected files(239pass1skip) with inherited SAM auth/mode variables cleared; initial
full invocation had3052pass104fail40skip. Avoid /tmp's16GB mount for this suite: its real
CLI fixtures create many large plugin/state trees. Use workspace TMPDIR; clean owned fixtures.

Early runtime security review found and fixed queued URL completion after process crash;
new crash/live control is proven discriminating. Catalog/pricing constitution and test
review passed. Code Mode helper signature verifies against exact upstream release identity.

## Production release evidence (2026-12-12)

- Raphaël answered the staging decision at 15:57 UTC: “Skip staging; release with a bounded production canary.”
- [PR #3113](https://github.com/raphaeltm/simple-agent-manager/pull/3113) merged as `65bddfedd604f466e451d98ddc3ccd4dfb5fd6ce`.
- [Exact main CI](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48995857796) and [production deployment](https://github.com/raphaeltm/simple-agent-manager/actions/runs/48997353621) passed. Runtime R2 publication, VM-agent upload, container rollout and deployed-commit verification passed. Public health was blocked by the installation's Cloudflare protection; the authoritative account-API commit check passed.
- The licensed archive, source/artifact hashes, helper signature, installer migration/tamper checks and pinned image verification are recorded in the PR and `scripts/diagnostics/acp-runtime-distribution.md`.
- Local security/Go, constitution, test, documentation and completion reviews passed. Both GitHub Codex findings were fixed and resolved. CodeRabbit skipped; its one trusted dispatch failed with bad credentials. Best-effort outcome recorded; no waiver required.
- Fresh VM canary task `01M9NJAE4DDJHJ4ZEM4NDS7DNE`, session `94f63347-b2fe-450a-841f-905ce51cc9ca`, completed at 16:51 UTC with exact `SAM_GPT63_PRODUCTION_CANARY_OK`, CLI `0.177.3-sam-c3.1` and adapter `2.14.0-sam-c3.1`. Node agent version matched the merge commit. The real ACP process ran `/opt/sam-codex-c2/current/bin/codex-acp`; logs confirm `session/set_config_option` applied `gpt-6.3-astra`, OAuth credentials were injected, and SAM MCP returned task instructions.
- Temporary model profile deleted. The canary workspace completed normal snapshot/sleep cleanup at 16:55:39 UTC (workspace deleted, snapshot available/sleeping). Its node also hosts unrelated work and was preserved.
- Remaining observability limit: no full deployed Instant session was exercised; its runtime stage, production image build and container rollout passed. No staging, stress, repeated provisioning or default changes.

Final task-completion review: A–F PASS. Earlier conditional release gates are satisfied by the explicit staging decision, exact main CI/deploy and real fresh-VM native-model canary above. No implementation criterion is deferred.
