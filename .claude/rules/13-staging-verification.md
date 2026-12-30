# Staging Deployment and Live Verification

Full procedure in `.agent-instructions/reference/rules/13-staging-verification-full.md`.

- Follow `scripts/quality/staging-video.md`. Secret Scan selects CI proof, a reviewed MP4 or reuse after docs (including public prose), tests or notes.
- SonarCloud gate tests still require staging.
- Two staging installations, `staging` (`sammy.party`) and `staging2` (`sammy2.party`), each with its own installation service, queue and data. Deploy only with `node scripts/deploy/staging-service.mjs`; no GitHub Actions staging deploy exists. Origins: `scripts/deploy/staging-services.json`.
- Each call except `smoke` runs through `exec_with_secrets` with `oidc: { audience: "<serviceOrigin>" }`, `secretNames: []`, `shell: "bash"` (fresh token per call). `smoke` uses `secretNames: ["SAM_PLAYWRIGHT_PRIMARY_USER"]`.
- `status` both, `reserve` the freer (not first: wake at `turnStarts`, end the turn), `deploy <inst> --wait` (exit 75: rerun the printed `job ... --wait`), `smoke`, live checks, `release` last; message the next task if early.
- A branch adding a Durable Object migration uses `staging2`, only if it will merge: main-based deploys fail there until it does, and redeploying main cannot undo it. Details: full reference.
- Authenticate Playwright against `https://api.sammy.party/api/auth/token-login` with `SAM_PLAYWRIGHT_PRIMARY_USER`; do not exchange staging tokens against production.
- Alternative without a stored token: when staging trusts production (`AGENT_SIGN_IN_TRUST`), exchange your workload identity at `https://api.sammy.party/api/auth/workload-identity-login` (audience = that URL) and add the returned session cookie in Playwright. staging2: workload identity only. Exact values and commands: the full reference, section 2.
- For VM/cloud-init/DNS/TLS infrastructure, provision a real VM, verify heartbeat and access, then clean it up.
- Before repeated, concurrent, or long-running staging tests that may materially increase the Cloudflare or VM bill, estimate the incremental cost or a conservative upper bound and check with Raphaël before starting. Keep routine verification bounded and promptly clean up test resources.
- If staging fails, inspect Cloudflare state/logs before changing code and do not merge with a known staging failure.
- For a millisecond collision agents cannot arrange live, see [rule 30](./30-never-ship-broken-features.md#a-millisecond-collision-that-cannot-be-arranged-live). Keep the live run and video.
