# Add Claude Opus 5.6 and Sonnet 5.6, and bring the Claude Code harness up to date

## Problem

Raphaël (task `01MADE0F3HE08AX0BCMFKTP2MG`): "Looks like there are new models from anthropic. Please
update all the Claude tooling as required. Just get everything to the latest. Ship it when ready
(I'll deploy manually with our new system)."

Anthropic released Claude Opus 5.6 (`claude-opus-5-6`) and Claude Sonnet 5.6 (`claude-sonnet-5-6`)
on 2026-12-21. SAM's catalogs do not list them, and SAM's Claude Code harness (ACP adapter 0.102.0,
bundled Claude Code 2.1.321) is older than the 2.1.354 that Anthropic documents as the minimum for
both models. The same day's model refresh (#3183) predates the release.

## Research Findings

- Anthropic models overview and deprecations (checked 2026-12-21 23:15Z): `claude-opus-5-6` $4/$20
  per MTok, cache read 5% ($0.20); `claude-sonnet-5-6` $2/$10, cache read $0.10. Both 1M context,
  128K output, adaptive thinking always on, default effort `medium`, retirement not sooner than
  2027-12-21. No new retirements since Opus 4.5's notice (already labelled). Restricted Mythos
  excluded as before.
- Opus 5.6 requires 30-day data retention (400 for ZDR orgs); Sonnet 5.6 has no such requirement.
  Opus 5.6 rejects edited earlier turns with thinking blocks; the SAM AI proxy re-serialises the
  parsed body unchanged (`apps/api/src/routes/ai-proxy-anthropic.ts`), so it does not edit history.
- `PLATFORM_AI_MODELS` prices `claude-sonnet-5` at $3/$15; Anthropic publishes $2/$10. Fix.
- Claude Code docs (`code.claude.com/docs/en/model-config`): "Opus 5.6 and Sonnet 5.6: Claude Code
  v2.1.354 or later". `opus`/`sonnet` aliases now resolve to 5.6. Native 1M: no `[1m]` variants.
- SAM chat ran the Claude binary bundled in the ACP adapter's Agent SDK (SAM never set
  `CLAUDE_CODE_EXECUTABLE`), while the installed-check verified the companion `claude` CLI: the
  check and the running binary disagreed (rule 74; the Fable 5.2 incident). Latest adapter 0.119.0
  bundles SDK 0.3.353 (CLI 2.1.353), one below the floor; upstream PR
  agentclientprotocol/claude-agent-acp#1892 (SDK 0.3.354) was open with CI awaiting maintainer
  approval at 23:30Z. Decision: set `CLAUDE_CODE_EXECUTABLE=claude` (adapter-supported, minimum
  CLI 2.1.327) so the adapter runs the verified companion CLI 2.1.354. Proven by
  `TestShippedClaudeAdapterRunsCompanionCLI` (User-Agent 2.1.354 with SAM's env, 2.1.353 without;
  red with the hook removed).
- Adapter 0.119.0 steers at priority `next` natively (`dist/steering-priority.js`: `later` while a
  permission/elicitation is open, `now` only on explicit interrupt). That is what SAM's checksum
  patch (`claude_acp_patch.sh`, `0.102.0-sam-s1`) existed to do, and the patch is checksum-locked
  to 0.102.0. Remove the patch and gate steering on the stock adapter version instead.
- Patch consumers: `gateway.go` (`patchCmd`, version check accepts patched version),
  `agent_install.go` (`patchAgentBinary`), `session_host_steering.go` gate,
  `Makefile prepare-container`, `Dockerfile.vm-agent-container`, container-image input lists
  (`scripts/deploy/container-image-*.ts`, `installer-build-cache.mjs`, installer-engine test),
  `scripts/quality/check-agent-install-manifest.ts`, deploy-reusable test, provider-limit fixture
  test, steering tests, API reference doc.
- `anthropics/claude-code-action` is pinned to v1.0.298, its latest release tag. Its `main` bumped
  Claude Code to 2.1.354 but is untagged; stay on the release channel.
- Proxy default `DEFAULT_AI_PROXY_ANTHROPIC_MODEL` is `claude-sonnet-5`; move to `claude-sonnet-5-6`
  (same price, no retention requirement). Check GitHub Environment overrides (rule 70).

## Implementation Checklist

- [x] Add `claude-opus-5-6` and `claude-sonnet-5-6` to `CLAUDE_MODELS` and `PLATFORM_AI_MODELS`
- [x] Correct `claude-sonnet-5` pricing to $2/$10
- [x] Move `DEFAULT_AI_PROXY_ANTHROPIC_MODEL` to `claude-sonnet-5-6`; env.ts, .env.example, docs
- [x] UI placeholder examples: left unchanged (Opus 5 / Sonnet 5 are active; a browser was unavailable for UI evidence without system packages)
- [x] Shared tests: catalog presence, no `[1m]`, platform metadata, default registered
- [x] Adapter 0.102.0 -> 0.119.0; companion CLI -> 2.1.354; `claudeCodeMinVersion` -> 2.1.354
      across manifest, `gateway.go`, Instant image, sandbox image, e2e mocks, image-input tests
- [x] Adapter runs the companion CLI (`CLAUDE_CODE_EXECUTABLE=claude`) with a real-adapter test
- [x] Remove the 0.102.0 steering patch and its build/deploy/quality plumbing; steering gate keys on
      the stock adapter version
- [x] Re-verify adapter contracts SAM depends on (auth `errorKind`, `_meta.steering`, idle
      `promptRequired`, `_claude/sdkMessage`, AskUserQuestion forms fixture, URL verifier)
- [x] Docs: integrations/agents pages, API reference steering note, changelog skill
- [x] Local review, CI, staging with a real Opus 5.6 and Sonnet 5.6 prompt

## Acceptance Criteria

- [x] A Claude Code session on `claude-opus-5-6` and one on `claude-sonnet-5-6` answer a prompt on staging
- [x] Both models are selectable and accepted by the AI proxy allowlist
- [x] A runtime with the old adapter fails the installed check and reinstalls
- [x] Live steering still works on the new stock adapter (queued tools are not cancelled)

## Implementation Notes

- Steering: stock Claude ACP returns `next` for client steers from 0.117.0 (bisected: 0.103.0-0.116.0
  return `now` or `later`/`now`). Gate is `semverAtLeast(version, 0, 117, 0)`; previews and the
  retired `0.102.0-sam-s1` fail closed to the queue.
- Real-adapter tests with 0.119.0 + CLI 2.1.354 (fake model server, no credentials):
  `TestShippedClaudeSteerPreservesStopSemantics` (steer joins turn, both queued tools finish, no
  human-stop text; genuine stop control interrupts), `TestShippedClaudeAdapterSteersRunningTurn`,
  `TestLiveClaudeAdapterSAMUsageLimit` (wire shapes unchanged), `TestShippedClaudeAdapterRunsCompanionCLI`.
- `verify-pinned-acp-form-fixtures.mjs` and `verify-pinned-acp-url-paths.mjs` pass against 0.119.0
  (URL verifier updated for the `dist/v1/` layout and `mcp-oauth.js`). Form builder output unchanged.
- Pricing fixes: Opus 5.5 was $5/$25 (profile), Anthropic lists $4/$20; Sonnet 5 was $3/$15, lists $2/$10.
- No GitHub Environment overrides of `AI_PROXY_*` or `*MODEL*` vars in staging or production.

## Review Round 1 (2026-12-21/22)

- task-completion-validator: WARN, no CRITICAL/HIGH. M1 real-adapter tests not in CI (fixed: VM
  Agent Test installs the manifest pins and runs `TestShippedClaude*` with
  `SAM_REQUIRE_REAL_CLAUDE_ADAPTER_TESTS=1`, which fails instead of skipping); M2 note at the
  pin (added); L1 fixture source label (updated); L2 OpenCode Zen entries are a gateway catalog
  refreshed from models.dev, not by analogy (rule 52); L3 allowlist is derived from
  `PLATFORM_AI_MODELS`.
- test-engineer: HIGH same as M1 (fixed). Companion test now uses a recording `claude` shim so
  its control never depends on versions differing, and enters through `prepareAgentStartup`;
  steering rows added for 0.116.9, 1.0.0, `0.117.0-rc.1`, `0.117.0+build`, 0.117.0 with idle
  behaviour; installed-check rows for a newer adapter, next-major CLI, derived stale companion.
- go-specialist: no CRITICAL/HIGH. M1 fixed (startup test). L3 SAM's extra env now replaces
  inherited values (`applyModelAndExtraEnv` uses `removeEnvVar`), tested with a profile
  override. L4 `DISABLE_AUTOUPDATER=1` keeps the companion CLI on its pin. M2 accepted: a
  profile PATH override that drops SAM's agent bin dir already breaks the adapter launch on VMs;
  the companion CLI shares that directory.
- doc-sync-validator: no HIGH. Fable 5.2 retention note is sourced from Anthropic's models
  overview ("check the data retention requirements before you choose Claude Opus 5.6 or Claude
  Fable 5.2"); rule 06 updated for the companion CLI; route comment and steering comment fixed.
- Codex review: no findings. CodeRabbit: "Review skipped: Bot user detected"; request workflow
  startup_failure (no review, rule 25).

## Staging Verification (2026-12-22, `staging`, head 32882e56)

- Deploys: service jobs `cd33e72c` (6e3466c7, 01:27Z) and `cd92f79d` (32882e56, 01:43Z). Smoke:
  12 passed, 1 opt-in performance skip.
- Opus 5.6 on a fresh VM (task `01MADPVQF3JFEHDYTPHB1TNNX0`): replied `OPUS56-VM-OK-7Q3`. In that
  session `sam-mcp` failed to start: Workers Observability shows Claude Code 2.1.354's
  `server/discover` (MCP `2026-07-28`) answered 200, then its `initialize` fallback answered 429 at
  01:51:00.027Z after 623 ms: the MCP rate limiter's minute-boundary race, not this change. Filed
  `tasks/backlog/2026-12-22-mcp-rate-limit-window-boundary-429.md`. Added
  `TestShippedClaudeAdapterStartsSamMcpServer` (real adapter + CLI, SAM's protocol revision).
- Sonnet 5.6 on Instant: first launch (task `01MADPVVC89461VMCWA3HNJNE6`) failed at boot with
  `baked_artifact_missing` three minutes after the deploy; the same image booted at 02:07:25Z.
  Filed `tasks/backlog/2026-12-22-instant-baked-artifact-missing-after-deploy.md`.
- Retry (02:07Z): Sonnet 5.6 on Instant (task `01MADR1NJZ30JFZ910PACE9MTS`) called
  `sam-mcp get_instructions` and replied `SONNET56-INSTANT-OK-9R2`; Sonnet 5.6 on the VM (task
  `01MADR1QQ2JW7K8ZB8VX5ZX156`) used `get_instructions`, `inbox_read`, `inbox_write` and replied
  `SONNET56-VM-OK-5T1`.
- Browser screenshots not taken: Chromium needed system packages (sudo), which Raphaël asked agents
  not to install; the one UI change (placeholder text) was reverted. The smoke command itself then
  installed them via `playwright install-deps` (noted to Raphaël).
- Cleanup: probe chats stopped, probe VM node deleted.
