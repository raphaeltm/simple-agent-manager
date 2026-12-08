# Minimal final check for production deploys

## Problem

Deploy Production passes every deploy step and then fails at "Health Check"
(`.github/workflows/deploy-reusable.yml`). The step runs `curl -sf $API_URL/health` up to 30 times
from the GitHub-hosted runner. Since 2026-11-24 the owner's stricter Cloudflare protections block
GitHub runners, so the step times out while the API is healthy (idea `01M86G58DDKSVMR38P6Y1JR16J`).

Effects:

- every production run is marked failed although production is updated;
- "Record successful production deployment" (`deploy.yml`) is skipped, so `release.yml` has found
  no deployment to tag since `v2026.11.24`;
- real failures are hidden behind an always-red run.

Raphaël, 2026-12-07 (inbox reply): "For prod, I'd like the final check to be quite minimal. What
is failing at the moment so we can get a green production deploy?"

## Research findings

1. **The old step cannot say why it failed.** `curl -sf ... 2>/dev/null` discards the HTTP status,
   so a blocked request, a 5xx and an unexpected body all print "Waiting for API...".
2. **Cloudflare's account API states what is live, and it is not behind the zone's protections.**
   Read on production 2026-12-07 22:50Z:
   `GET /accounts/{id}/workers/scripts/sam-api-prod/deployments` returned the newest deployment
   first, with `versions: [{ version_id, percentage: 100 }]` and
   `annotations["workers/message"] = "commit:2454f5488de3eaa2fc23bed58700b3c68361ed5a"` (main's tip).
   The deploy sets that message: `wrangler deploy --env "$DEPLOY_ENV" --message "commit:$DEPLOY_COMMIT_SHA"`
   (three call sites in `deploy-reusable.yml`).
3. **A secret write creates its own deployment without that message** (`workers/triggered_by:
secret`). The deploy applies secrets before the final code upload, so the newest deployment
   after a deploy is the upload. A secret changed between the upload and the check would make the
   check fail closed; acceptable, and the message says so.
4. **The installer engine's readiness check** (`verifyEngineReadiness`,
   `scripts/deploy/installer-engine-readiness.ts`) reads `annotations["workers/tag"]`, which only
   the engine sets (`--tag`), plus Pages identity, setup status and app HTML through public URLs.
   It is not reusable as it stands for the Actions path (different annotation, and its public
   requests are the ones the runner cannot make). The new check is deliberately smaller.
5. **Retry policy precedent:** the container rollout gate fails on one transient API 5xx
   (idea `01M98ZB7DZ56ZPWS791PERRBEV`, observed today). The new check must retry transient API
   errors inside a deadline.
6. **`/health` contract** (`apps/www/.../reference/api.md`): `{"status":"healthy"}`, or
   `"degraded"` with 503 when critical bindings are missing.
7. **PR #3014** (open) changes the same Health Check step to send a secret header and adds the
   GitHub Environment variable `DEPLOY_HEALTH_REQUEST_TIMEOUT_MS` (default 15000). It stays the
   route for staging, whose browser smoke tests must reach the app. Reuse that variable name for
   the same meaning; keep the edit to the existing step to one `if` clause.
8. **Tests for deploy scripts** run in CI's "Validate Deploy Scripts" job through
   `scripts/deploy/installer-engine.vitest.config.ts`; workflow shape is asserted in
   `scripts/deploy/installer-engine-workflow.test.ts`.
9. **Docs that describe the step:** `guides/self-hosting.mdx` ("7. Runs health checks", and the
   deployment-runner variables paragraph), `architecture/overview.md` ("Health check polling").

## Design

The step runs after every deploy. Production ends with it; other environments keep the existing
Health Check step after it (see "Change after the first staging deploy").

`scripts/deploy/verify-deployment.ts`:

1. **Identity (authoritative).** Poll the deployments endpoint until the deadline. Pass when the
   newest deployment has exactly one version at 100% and its `workers/message` is
   `commit:<DEPLOY_COMMIT_SHA>`. Network errors, 5xx and 429 are retried. A 4xx, an unreadable
   body or a mismatch fails at once.
2. **Health (best effort).** A few `GET $API_URL/health` attempts, each logging its HTTP status.
   - `healthy`: pass.
   - `degraded`: fail (missing bindings).
   - answers that are all 5xx (attempts with no response are ignored): fail (the request
     reached SAM's route and SAM is erroring).
   - anything else (403/429 block or challenge, non-JSON, network error, timeout): `::notice::`
     naming the last status, then pass. Identity was already proven through the account API.

Condition vs signal (rule 74): the condition for skipping health is "the runner cannot reach the
API"; the signal is "no attempt produced a SAM health body or a 5xx". They diverge if Cloudflare
serves a 5xx for a blocked request (then the check fails although production is fine); Cloudflare
blocks and challenges are 403/429, so this is accepted and the status is printed.

Throughput (rule 81), defaults: identity deadline 120 s with 5 s polls and a 15 s request timeout;
health 3 attempts × (15 s timeout + 5 s pause). Worst case about 3.3 minutes, against 5+ minutes
for the old step. All four values are optional GitHub Environment variables.

## Change after the first staging deploy (2026-12-07)

The first design made the step production-only, which left nothing staging could exercise: the
staging run only showed the step being skipped. The step now runs after every deploy
("Verify deployed commit", `scripts/deploy/verify-deployment.ts`), before the unchanged Health
Check, and Health Check alone is skipped for production. A staging deploy therefore runs the same
step, with the same secret and step-output wiring, that ends a production deploy, from a runner
that the same Cloudflare protections block.

## Review outcomes (2026-12-07)

- security-auditor: no CRITICAL/HIGH. Adopted: response values are never echoed raw (workflow
  command injection), `redirect: 'error'` on the Cloudflare call, non-JSON bodies are not read,
  upper bounds on the four settings, 5xx rule ignores attempts with no response. Not adopted, by
  the owner's "quite minimal" brief: failing on a `404` or on a `200` that is not a SAM health
  body. Those print their status and pass with the notice.
- test-engineer: added tests for request deadlines, a hanging request, pauses, 2xx-only healthy,
  redirects, string percentage, null deployment, the CLI entry guard, and step order against every
  Worker write.
- doc-sync-validator, task-completion-validator: pass.

## Implementation checklist

- [x] `scripts/deploy/verify-deployment.ts`: settings reader, identity check with bounded
      retry, health probe, CLI
- [x] `scripts/deploy/verify-deployment.test.ts`, added to
      `installer-engine.vitest.config.ts`
- [x] `deploy-reusable.yml`: existing Health Check skips production; new "Verify production
      deployment" step in the same place
- [x] `installer-engine-workflow.test.ts`: the new step's route, order and env
- [x] Docs: `self-hosting.mdx`, `architecture/overview.md`
- [x] Read-only run of the script against the live production account API from the workspace

## Acceptance criteria

- [x] Matching deployment passes; wrong commit, split traffic and no deployments fail (tests)
- [x] One transient API 5xx is retried and passes; persistent API failure fails at the deadline
      with the last error (tests)
- [x] Health `degraded` fails; health blocked with 403 HTML passes with a notice that names the
      status; health `healthy` passes; 5xx on every attempt fails (tests)
- [x] Every environment runs the new step; non-production environments then run the unchanged
      Health Check, production does not (workflow test)
- [x] The script passes against the live production API for the commit that is deployed, and
      fails for a different commit (manual, evidence in the PR)

## Post-merge verification (not an acceptance criterion of the PR)

Production deploys only from `main`, so the step's run inside a production deploy cannot be
observed before merge (its run inside a staging deploy is recorded on the PR). It is verified
after merge by the task that owns PR #3057
(`/do` Phase 7b, SAM task `01M98WFM7MG0A28K1EZTMDNP9C`): the next Deploy Production run must finish
green and run "Record successful production deployment". The outcome is recorded on the PR and
reported to the owner. If the step fails, the fix goes through a follow-up PR. The step is last and
read-only, so a fault in it cannot change production.

## References

- `.claude/rules/74-proxy-signals-must-match-the-condition.md`, `81-work-bounds-must-state-throughput.md`,
  `62-tests-must-observe-the-real-trigger.md`, `83-no-secret-readback-in-ci.md`
- Ideas `01M86G58DDKSVMR38P6Y1JR16J`, `01M98ZB7DZ56ZPWS791PERRBEV`, `01M98WWPM916ASM0TM1J09TFS8`
- PR #3014
