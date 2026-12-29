# Staging Deployment and Live Verification

Full procedure in `.agent-instructions/reference/rules/13-staging-verification-full.md`.

- Follow `scripts/quality/staging-video.md`. Secret Scan selects CI proof, a reviewed staging MP4 or reuse after docs, tests or notes.
- Available installations, domains and origins: `scripts/deploy/staging-services.json`. Each has its own queue and data. Deploy only with `node scripts/deploy/staging-service.mjs`; no Actions staging deploy.
- Service calls: `exec_with_secrets`, fresh `oidc: { audience: "<serviceOrigin>" }`, `secretNames: []`, `shell: "bash"`. Smoke follows registry `smokeAuth`: token mode needs `SAM_PLAYWRIGHT_PRIMARY_USER`; workload identity needs the API `/api/auth/workload-identity-login` audience and no stored secret. Full reference has commands.
- `status` all, `reserve` a free or shorter queue, wake at `turnStarts`, `deploy <inst> --wait` (exit 75: resume printed `job ... --wait`), `smoke`, live checks, cleanup, `release`; message the next task if early. If wakes are unavailable, ask the coordinator for a timer. Never poll or bypass turns.
- New Durable Object migrations use `staging2` only if intended to merge. Until merge, main deploys fail there; redeploy cannot undo migrations. See full reference.
- Sign Playwright into the selected API; never send staging credentials to production. Workload login needs owner-set `AGENT_SIGN_IN_TRUST` (staging2 uses it). Exact values: full reference, section 2.
- For VM/cloud-init/DNS/TLS infrastructure, provision a real VM, verify heartbeat and access, then clean it up.
- For GCP, inspect the test identity's project → user → installation pool. OAuth alone supplies no compute. Source order permits Hetzner reuse/fallback; use an approved GCP-only test pool. Provider-specific tests need deliberate pool selection. See “Compute for VM tests” in the full reference.
- Bound tests and clean up promptly. Estimate incremental cost and check with Raphaël before repeated, concurrent or long-running Cloudflare/VM tests that may materially increase the bill.
- If staging fails, inspect Cloudflare state/logs before changing code and do not merge with a known staging failure.
