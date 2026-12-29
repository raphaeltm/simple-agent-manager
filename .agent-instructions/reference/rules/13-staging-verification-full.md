# Staging Deployment and Live Verification (Hard Merge Gate)

## Read First: Local-First Development Applies

Before you reach this rule, you should already have exhausted local verification per `.claude/rules/29-local-first-debugging.md`. Staging is the **final integration gate**, not the development environment. If you're about to deploy to staging for the first time, ask yourself: "Have I proven every piece of this locally that CAN be proven locally?" If not, go back.

If staging behavior is wrong, **READ THE LOGS before changing any code** — never guess-and-redeploy. See Rule 29 for the log location matrix (wrangler tail, `/admin/logs`, node `LogsSection`, `journalctl`, `docker logs`).

## This Is a Merge-Blocking Requirement

Before reserving, read Secret Scan in the ready PR run. Only the complete
diff can qualify for [CI proof](../../../scripts/quality/staging-video.md).
When it does, verify the required jobs passed in that run, link the run
and omit the deployment, smoke and video steps below. Repeat on each head.
For “Reused verified record”, retain the original evidence and check the
selected jobs passed again without reserving another turn.

Every other PR must:

1. Deploy successfully to staging through its installation service (`scripts/deploy/staging-service.mjs deploy ... --wait` exits 0)
2. Be verified on the live staging app using Playwright and test credentials
3. Confirm that the new feature works AND existing workflows are not broken

The author cannot waive staging with a label or PR description.

## Staging vs Production Domains

| Environment    | Base Domain                | App URL                                | API URL                                |
| -------------- | -------------------------- | -------------------------------------- | -------------------------------------- |
| **Staging**    | `sammy.party`              | `https://app.sammy.party`              | `https://api.sammy.party`              |
| **Staging 2**  | `sammy2.party`             | `https://app.sammy2.party`             | `https://api.sammy2.party`             |
| **Production** | `simple-agent-manager.org` | `https://app.simple-agent-manager.org` | `https://api.simple-agent-manager.org` |

**Staging is `sammy.party`, NOT `simple-agent-manager.org`.** When verifying PRs, always test against the staging domain.

## Registered Staging Installations

The available installations are registered in `scripts/deploy/staging-services.json`. Each has its own Workers,
D1, KV, R2, Pages, DNS zone, Pulumi stack, users and data, and its own **installation service**
(a Cloudflare Worker plus a builder container, in staging mode) that deploys it and keeps its
deploy queue. The original installations share a Cloudflare account; a fresh installation uses
the account and cloud connections its owner selects. The table below describes the original pair;
the registry is authoritative for additional installations and their domains.

| Installation | App                        | API                        | Prefix / stack      |
| ------------ | -------------------------- | -------------------------- | ------------------- |
| `staging`    | `https://app.sammy.party`  | `https://api.sammy.party`  | `sam` / `staging`   |
| `staging2`   | `https://app.sammy2.party` | `https://api.sammy2.party` | `sam2` / `staging2` |

The service origins are in `scripts/deploy/staging-services.json` (`serviceOrigin`). Agents reach
a service with a SAM workload identity token whose audience is that origin; the service trusts
SAM's issuer and this project. There is no GitHub Actions path for staging deploys: the
`Deploy Staging` workflow and its GitHub-deployments lease were retired on 2026-12-14. Never deploy
an installation by any other route while its service manages it.

**Choosing one.** Run `status` on every available registered installation (section 1) and reserve
one that is free or has the shorter queue. Independent queues allow concurrent verification. A
branch that adds a Durable Object migration must use `staging2` (below).

**The staging2 account to use.** Since 2026-11-17 the working account is
`test-user@simple-agent-manager.org` (user `staging2-test-user`, superadmin). Raphaël added its
own credentials by hand: a Claude Code OAuth credential, a GCP cloud credential, and a platform
`google-infrastructure` integration. Run sessions and VMs as that user. The two bootstrap users
(`staging2-agent-admin`, `staging2-agent-user`) have no credentials of their own.

**Signing in to staging2.** Use workload identity; no separate token exists for staging2.
Audience `https://api.sammy2.party/api/auth/workload-identity-login`; target the configured working
test account (`test-user@simple-agent-manager.org`, user `staging2-test-user`). If trust refuses
that account, report the missing owner configuration; the bootstrap accounts have no compute
credentials and are not substitute VM-test identities.
Add the returned cookie for `.sammy2.party`. The issuer and allowed source project/user are the
same as for `staging`. The trust is a Worker secret of staging2 that a person sets; agents never
change it.

The registry's optional `smokeAuth` selects the authentication path and intended account. Do not
try the primary installation's smoke token on another installation as an authentication fallback.

**Secrets and credentials.** Each installation's Worker secrets, platform credentials, pool
machines and sign-in trust are set up by a person (Raphaël), by hand, never copied between
installations (policy 795e72a6, `.claude/rules/83-no-secret-readback-in-ci.md`). Agents do not
touch a service's owner settings.

**Querying staging2 directly.** Same account and `$CF_TOKEN` as staging. Look the D1 id up by
name (`sam2-staging2`): `GET /accounts/$CF_ACCOUNT_ID/d1/database?name=sam2-staging2`.

**Resetting staging2 is a person's job.** Agents cannot tear an installation down through its
service. The Actions Teardown workflow still exists for a person; a teardown erases staging2's
manual setup (credentials, pool, sign-in trust), which Raphaël then redoes. A person-only reset on
the service page is tracked in `tasks/backlog/2026-12-14-staging2-person-only-reset.md`.

**Branches that add a Durable Object migration.** Durable Object migrations only move forward.
Once a commit deploys a tag that `origin/main` lacks (a new `[[migrations]]` entry in
`apps/api/wrangler.toml`), every main-based deploy to that installation fails the migration
preflight (`scripts/deploy/durable-object-migrations.ts` refuses a deployed tag that is missing
from the checked-in history) until that commit merges. Redeploying `origin/main` does **not**
undo it: it is refused for exactly that reason, and the tag cannot be rolled back.

- `deploy staging` refuses such a commit with exit 3 (`scripts/deploy/check-staging-do-migrations.mjs`,
  which fails closed when it cannot compare the two files). Use `staging2`.
- Use `staging2` for such a branch only when you intend to merge it. Until it merges, staging2
  takes no main-based deploys, so say so in your PR and in the task's status. After it merges,
  other branches must update from `origin/main` before they can deploy to staging2.
- If the branch will not merge after all, file an inbox item asking Raphaël to reset staging2,
  and release. Do not try to fix it by redeploying `main`.

### Registering another installation

1. The owner buys/adds a domain, completes the installer and its first deployment, then enables
   **Settings → Staging mode** on the installation service and configures **Agents** trust for
   this SAM project. Domain, Cloudflare token/gateway/billing and Google consent/IAM actions
   remain owner actions. Agents cannot perform the first installation through the staging API.
2. The owner signs into the new app, configures its intended test account's AI and cloud
   connections, and sets `AGENT_SIGN_IN_TRUST` on that installation's **API Worker**, allowing
   the source project/user and the intended test target. Service Agents trust and application
   sign-in trust are separate. Never copy or read back another installation's secrets.
3. Once the service's actual origin and domain exist, add an alias such as `staging3` to
   `scripts/deploy/staging-services.json` with `serviceOrigin`, `baseDomain`, and workload-identity
   `smokeAuth` targeting that test account. Do not commit guessed domains or null service entries.
   A fresh installer generates its own resource prefix/stack; this alias needs no entry in the
   legacy `staging-installations.mjs` GitHub deployment registry.
4. Verify status, reserve, deploy with `--wait`, smoke, live checks and release using the alias.
   Fresh staging-mode and adopted deployments preserve owner-set API sign-in trust when no new
   value is supplied; this does not create trust when it is absent. Ordinary fresh production
   installations retain the default of disabling unspecified workload sign-in.

### Compute for VM tests

An enabled `google-infrastructure` integration enables Google OAuth; it does not supply a
compute credential. The working accounts on the original installations use personal Google Cloud
connections, while their shared installation pools offer Hetzner. Inspect the effective pool for
the **actual signed-in test user and project**: project → user → installation. An existing empty
or disabled higher-scope pool can shadow working lower-scope capacity. There is no pool-reset or
inherit button; report such fixtures rather than changing D1 directly.

For a connection, the owner uses **Settings → Infrastructure → Cloud accounts → Connect account
→ Google Cloud → Connect with Google**, chooses the credited project/default zone, and completes
**Connect with WIF**. This consent authorizes short-lived runtime
credentials; an agent does not need the owner's ongoing browser session. A personal connection
does not make the installation's shared fallback GCP-capable. Shared GCP setup is separate owner
work, required for users who must inherit it.

GCP-first source order affects new placements but still permits fallback and reuse of existing
Hetzner machines. For ordinary tests that must land on GCP, use an approved GCP-only test pool
(exclude its Hetzner source) and a project without an overriding pool; verify selected provider,
provisioning, heartbeat and an actual chat reply. Ask before changing an existing staging pool.
An explicit provider test must deliberately use suitable pool capacity; provider selection cannot
override an excluded source. Remove and count every test VM, workspace and chat afterward.

## Why This Exists

Local tests run against Miniflare mocks. CI runs unit tests in isolation. Neither environment has real OAuth, real DNS, real D1/KV/DO persistence, or real VM infrastructure. Bugs that only manifest in the real Cloudflare environment have shipped to production repeatedly because agents treated staging verification as optional.

## Step-by-Step Procedure

### All CI Checks Must Pass

All checks — including **SonarCloud Code Analysis** — MUST pass before merge. The only substitute for a green SonarCloud is an accepted SonarCloud exception (below), under which the `SonarCloud Code Analysis` check itself stays red (`finding incorrect`) or has no green result (`never ran`). SonarCloud provides valuable feedback on code quality, duplication, and potential bugs. Treat its findings the same as any other CI failure: investigate, fix, and only merge when green or excepted.

CI reads SonarCloud's result for you. The `SonarCloud on PR head` job (`scripts/quality/check-sonarcloud-head.ts`) runs on every ready PR after the rest of the suite, reads the SonarCloud app's check run on the exact head commit, and the required `Durable Object Workers` gate depends on it. Do not report "SonarCloud passed" from memory or from an older commit: quote that job's summary, which names the check run, its conclusion and completion time.

- **Red, still running, or ended without a verdict (cancelled, neutral):** governed by `SONARCLOUD_GATE_ON_FAILURE` in ci.yml. The newest SonarCloud run on the head decides: a re-analysis still running after an earlier green one is not green, and a newer run without a verdict never hides an earlier failure. Fix the findings and push. For a run that was still going, re-run this one job once it finishes; its summary prints the command (`gh run rerun <run-id> --job <job-id>`, which re-runs the merge gate too). `gh run rerun --failed` does not re-run it just because it warned; it re-runs it only when a job it depends on failed.
- **No result:** SonarCloud skips some pushes (about a quarter in December 2026) and posts nothing. Governed by `SONARCLOUD_GATE_ON_MISSING`. Re-run the job if a result appears later, or push a new commit.
- **Both switches are `report` for now** (warning only) until the owner decides on the measured noise. A warning from this job still means SonarCloud is not green on this commit, and the rule above still applies. A `could not decide` warning means the result is unknown: read the SonarCloud check yourself. Report-only is not a documented non-blocking exception: a warning from this job blocks merge the way a red check does, unless an exception was accepted.

#### SonarCloud exception (agent-written)

SonarCloud is the one check an agent may pass on its own judgment, in exactly two cases, by posting a **PR conversation comment** (not a PR-body edit, which restarts all of CI) and then re-running the job. The marker must be the comment's first line; a marker inside a code fence, a quote, an HTML comment or after other text is not an exception, so documenting the format never grants one:

```text
SonarCloud exception: never ran
Commit: <the full 40-character head SHA>
Reason: <why this is SonarCloud failing to run, not a problem with the code>
```

```text
SonarCloud exception: finding incorrect
Commit: <the full 40-character head SHA>
new_security_rating: <why this failed condition is wrong>
<issue key>: <why this finding is wrong>
<issue key>, <issue key>: <one cause that explains both>
```

- **never ran** counts only when SonarCloud produced no verdict on the head: no check run 20 minutes after its chance to run began (the later of the push and the PR's creation), or a run without a quality-gate result (still going, or ended as cancelled or neutral) 20 minutes after that run started. Earlier than that the job says "too early". Its `Reason:` line needs at least 40 characters too. A completed failure on the head is never hidden by a later run without a verdict. A result SonarCloud posts later always wins over this comment, so **re-run the job right before merging on a "never ran" exception, and merge only on that run**.
- **finding incorrect** counts only when SonarCloud failed on the head and its latest analysis of the PR is that commit. Every failed condition needs a line of its own (the metric key, with no other key on that line), and every finding behind a failed rating or hotspot condition is named by its issue or hotspot key, exactly once (a rule key does not stand in for its findings). Findings with one cause may share a line that names each of them (`KEY1, KEY2: reason`). Each reason needs at least 40 characters, on one line, and no two lines may give the same reason. A blanket line does not pass, and neither does a condition listed beside its findings. Other lines of prose are ignored. Issue keys look like `AZ...` strings; copy them from the job summary or SonarCloud, never into a test fixture (the secret scan reads them as API keys). Coverage and duplication conditions, which have no individual findings, need only their own line. The job refuses the exception when it cannot list the findings behind a condition: an unknown metric, a failed rating with no open findings returned, more than 500 findings, or an analysis of another commit. The job checks that every key is covered; whether each reason is true is for the reader, and the job prints the whole comment in its summary.
- **Who may write one:** users with write or admin permission on the repository, and the SAM app account `simple-agent-manager` (one identity shared by every agent, not a per-agent permission). Comments by other apps or by users with read access, comments edited by anyone but their author, hidden comments, and comments naming another commit do not count. A push needs a new comment. Only the newest 100 PR comments are read.
- **A pass is read once.** A green job stays green until it runs again: a SonarCloud result that arrives later, or a hidden exception, counts only on the next run of this job. The author of a comment (for the shared app account, any agent) can edit it to name a new head; the job then accepts it as written.
- **The bar is very good reasoning.** Use it when SonarCloud genuinely failed to run, or when you can show a finding is wrong. It is not a way around findings you have not read. A code-level suppression comment still needs the owner's approval each time.

This exception is specific to SonarCloud. For every other check, the general rule below is unchanged: only a human can approve an exception, in the PR.

GitHub may label some checks as informational, advisory, or not strictly required by branch protection. If the check is red or reports failure, agents must still treat it as a real merge blocker. Failed PR Evidence, SonarCloud, lint-adjacent, quality, or evidence checks must be inspected and resolved before merge. Do not summarize them away as "non-blocking" unless the repository explicitly documents that exact check as non-blocking or a human explicitly approves the exception in the PR (for SonarCloud, the agent-written exception described above).

### 1. Staging Deployment Must Be Green

Staging deployment is **manual**: nothing deploys a branch automatically. One command,
`node scripts/deploy/staging-service.mjs`, does every step (`--help` lists them and its exit
codes).

**Every call except `smoke` needs a fresh workload identity token.** Run each call through the
SAM MCP tool `exec_with_secrets` with `oidc: { audience: "<that installation's serviceOrigin>" }`,
`shell: "bash"`, `secretNames: []` and `cwd` set to your worktree. SAM injects `SAM_OIDC_TOKEN`
into that one process; the script checks the audience and never prints the token. A token lasts
about 5 minutes: never reuse one across calls. Example:

```json
{
  "shell": "bash",
  "secretNames": [],
  "cwd": "<worktree>",
  "oidc": { "audience": "<serviceOrigin of staging2 from scripts/deploy/staging-services.json>" },
  "command": "node scripts/deploy/staging-service.mjs status staging2"
}
```

1. **Pick an installation.** Run `status <name>` for every available name in the registry (holder,
   queue, your place) and take one that is free or has the shorter queue. A branch that adds a Durable
   Object migration tag `origin/main` lacks must use `staging2` (see "Registered Staging Installations";
   `node scripts/deploy/check-staging-do-migrations.mjs staging --commit HEAD` runs the check on
   its own).
2. **Reserve:** `reserve <installation>`. The label defaults to your branch and the task to
   `SAM_TASK_ID`. The output shows your position and `turnStarts`. If you are not first, schedule
   a one-time SAM wake (`schedules_write` `create`, `message_session`) for `turnStarts`, persist
   its ID, and end the turn or do independent work. If scheduling is unavailable, tell the
   coordinator that a timer is needed; do not poll or bypass the queue. Reserving again renews your
   place without losing it. When the slot frees, the head of the queue has a turn of 10 minutes
   (the service's grace setting) to deploy; after an early release the head's turn lasts until
   the holder's announced expiry plus grace. A reservation expires after 8 hours unless renewed.
3. **On your turn, deploy:** `deploy <installation> --wait` (`--hold N`, default 30, capped by
   the service, 120 by default). The hold is counted from when the service **accepts** the deploy: it
   ends after a 30-minute build allowance plus N minutes, and the tool prints `slot held until`.
   A build that runs longer than the allowance eats into your live-check time, so pick N for the
   whole verification and check the printed expiry before you start. It pushes `HEAD` to
   `agent/<branch>` in the installation's internal repository, deploys it, and follows the build.
   - Exit 4: not your turn yet, another job is running, or rate limited. Go back to step 2.
   - Exit 75: the build is still running and the token is about to expire. Run the printed
     `job <installation> <jobId> --wait` again, each time with a fresh token, until it exits 0
     (completed) or 5 (failed: the phase, failure and log tail are printed).
   - Exit 6: the service refused the commit. Read the message (for example,
     `SOURCE_UNSUPPORTED` means rebase onto `origin/main`).
   - Exit 3: the Durable Object migration check refused a deploy to `staging`; use `staging2`.
     Redeploying your branch while you hold the slot renews the hold from that moment.
4. **Smoke tests:** `node scripts/deploy/staging-service.mjs smoke <installation>`, optionally
   followed by `-- <spec file>`. It prepares Playwright and Chromium itself; the first run in a
   workspace can take a few minutes while it installs system libraries. Exit 0 means the selected tests passed (with no spec file, every
   smoke test); exit 6 means the installation refuses authentication. Choose `exec_with_secrets`
   inputs from the installation's registry `smokeAuth` (absent means token mode):
   - Token mode: `secretNames: ["SAM_PLAYWRIGHT_PRIMARY_USER"]`, no `oidc`.
   - Workload identity: `secretNames: []` with
     `oidc: { audience: "https://api.<baseDomain>/api/auth/workload-identity-login" }`. The registry target identifies
     the working test account. The CLI owns one session for the suite and revokes it afterward;
     browser contexts borrow its private storage state. Never print tokens/cookies or persist them
     in recordings, traces, commits or public artifacts. `SMOKE_AUTH_MODE` and `SMOKE_AUTH_TARGET`
     are explicit overrides for a deliberate test, not permission to change identity silently.
   The opt-in admin/Runtime performance audit is the same command with
   `env: { "SAM_PERFORMANCE_AUDIT": "true" }` and `-- admin-runtime-performance.spec.ts`.
5. **Live checks:** verify the feature end to end (section 2, and the infrastructure checks where
   they apply) **on the installation you deployed**, using `app.<baseDomain>` and `api.<baseDomain>`
   from its registry entry and the intended test account. Keep the hold for all
   of them.
6. **Release:** `release <installation>`, only after every live check and after cleaning up test
   resources. Release also removes you from the queue if you were waiting. **If you release
   early, message the next task in the queue** (`send_durable_message` to its SAM task ID from
   `status`) so it can take its turn before its scheduled wake. A finished deploy is not a release.

The service runs no checks of its own: the Durable Object migration check and the smoke tests are
yours to run. Two audits need secrets that exist only in the `staging` GitHub Environment, so they
stay in Actions, deploy nothing, and target primary `staging` only. Run them while you hold the
`staging` slot:

- **GitHub-trigger audit:** prepare and verify locally (`node scripts/e2e/github-trigger-staging.mjs
--phase=prepare|verify`); send the prepared fixture (signed webhook, or a real GitHub-originated
  issue event, `scripts/e2e/github-originated-audit.mjs`) with
  `gh workflow run staging-github-trigger-audit.yml --ref <branch> -f github_trigger_audit_fixture='<json>'`
  (in a SAM session, through `exec_with_secrets` with `github: { access: "write" }` and an `idempotencyKey`).
- **Storage activation:** no longer needed. Migration 0288 publishes the activation record on the
  first deploy that applies it, and later deploys leave it alone
  (`docs/architecture/reliability-c-storage-rollout.md`). The `Reliability Storage Activation`
  workflow remains for read-only preflight and evidence on `staging`, pinned to the stored
  `rateCutoverAt`; it cannot target `staging2`.

For container-backed Instant verification, `deployEngineApi` snapshots container rollout identities
before publishing the API Worker and waits for completion through the shared
`scripts/deploy/container-rollout.ts` gate. A service deploy completes only after its pinned
rollouts finish. A service deploy reuses or appends to unchanged images and, in staging mode, rolls
new ones out in one step; the job's timings name each image's outcome and cause
(`container-image <class> <outcome> <cause>`). In staging mode an image may also stay up to a day
after its full build although its apt, npm or PyPI packages moved (cause `staging-recent-*`, with its
age); to test newer packages, change the Dockerfile. A `reused` image starts no rollout when the application already runs it; one recorded by an
earlier deploy than the last can still start one, and the gate waits for it. Still verify the new Instant node's recorded `agent_version` matches the deployed
`VM_AGENT_REQUIRED_VERSION`: the authenticated `/ready` callback logs
`instant_session.agent_version_mismatch` without rejecting readiness, while `/health` reports liveness.

If the deployment fails:

- Read the job: `job <installation> <jobId>` prints the phase, failure and log tail.
- **Distinguish code failures from configuration failures:**
  - **Code failure** (build error, type error, migration preflight): fix it in your branch, push,
    and deploy again on your turn.
  - **Configuration failure** (a missing secret, credential or service setting): **alert the user
    immediately** with the exact missing item. Do not change the service's owner settings, do not
    skip staging verification, and do not merge without it.
- **Check for a systemic failure** before assuming your code broke it: if `status` or recent jobs
  show the same failure for other branches, alert the user that staging deploys are broken.
- **A failed staging deployment is the same severity as a failed test: it blocks merge.**

### 2. Log In and Verify Using Playwright

After deployment succeeds, verify the live app **of the selected installation**. Resolve
`baseDomain` and `smokeAuth` from `scripts/deploy/staging-services.json`; use
`https://app.<baseDomain>` and `https://api.<baseDomain>`. A primary-staging login does not test
a branch deployed elsewhere. Do not use the production `SAM_API_URL` for staging authentication.

1. Authenticate inside the Playwright process, without printing tokens or cookies. For the smoke
   suite, the CLI already prepares a private browser storage state and revokes its session when
   the suite finishes. Put feature-specific browser checks in that suite when appropriate.
2. For a separate live script, use the same registry authentication choice. Token mode posts
   `{ token: process.env.SAM_PLAYWRIGHT_PRIMARY_USER }` to the selected API's
   `/api/auth/token-login` using `context.request`; verify success before navigating.
3. Workload identity requires `exec_with_secrets` with `secretNames: []` and an OIDC audience
   equal to the selected API's complete `/api/auth/workload-identity-login` URL. Post the token
   and configured test target from inside the browser script:

   ```js
   // api, app, baseDomain and target come from the selected registry entry.
   const response = await context.request.post(`${api}/api/auth/workload-identity-login`, {
     data: { token: process.env.SAM_OIDC_TOKEN, target },
   });
   if (!response.ok()) throw new Error('Workload sign-in refused; check owner trust and target.');
   const { sessionCookie } = await response.json();
   const separator = sessionCookie.indexOf('=');
   await context.addCookies([
     {
       name: sessionCookie.slice(0, separator),
       value: sessionCookie.slice(separator + 1),
       domain: `.${baseDomain}`,
       path: '/',
       httpOnly: true,
       secure: true,
       sameSite: 'Lax',
     },
   ]);
   await page.goto(app);
   ```

   Keep the response in memory or a private file under `.tmp/`; never print it or include it in
   traces, recordings, commits or PR evidence. The owner configures application trust on the
   selected API Worker. If sign-in refuses the intended target, report it; do not silently use a
   credential-free bootstrap account or another installation's token. Public reference:
   `apps/www/src/content/docs/docs/guides/agent-sign-in.md`.

4. Verify the changed feature and core workflows on that app. Keep the queue hold throughout.
   In a `finally` block, remove every test chat, workspace and node, confirm their counts, then
   sign out:

   ```js
   await context.request.post(`${api}/api/auth/sign-out`, {
     data: {},
     headers: { origin: app },
   });
   ```

   Confirm sign-out succeeds before closing the browser. Deleting
   an authentication session does not stop VMs or deployments. Release the queue last.

### 3. Report Evidence

Include verification evidence in the PR description or as a comment:

- Screenshots from Playwright for UI changes
- API response verification for backend changes
- Console error checks (no new errors in browser console)
- Specific flows tested and their outcomes

## Verification Checklists

### For ALL Code Changes (Regression Check)

Every PR must verify these existing workflows are not broken:

- [ ] App loads without errors at `https://app.sammy.party`
- [ ] Dashboard renders with project cards visible
- [ ] Can navigate to a project page
- [ ] Settings page loads and displays current configuration
- [ ] No new console errors in the browser developer tools
- [ ] API health endpoint responds: `https://api.sammy.party/health`
- [ ] Observability noise check passes: `pnpm quality:observability-noise` (requires `CF_TOKEN`, `CF_ACCOUNT_ID`; optionally `OBSERVABILITY_DB_ID`)

### For UI Changes (Additional)

- [ ] Changed pages/components render correctly
- [ ] Interactive elements respond to clicks, form submissions, navigation
- [ ] Data displays accurately (lists, details, status indicators)
- [ ] Mobile/responsive layout is acceptable
- [ ] No layout breaks on pages adjacent to the changed components

### For API/Backend Changes (Additional)

- [ ] Affected API endpoints respond correctly
- [ ] Data persists and loads correctly through the UI
- [ ] Background processes (DOs, cron jobs) function as expected
- [ ] Error handling returns appropriate responses (not 500s or raw errors)

### For Infrastructure/Agent Changes (Additional)

- [ ] Workspace creation and lifecycle operations work
- [ ] VM agent heartbeats arrive at the control plane
- [ ] WebSocket connections establish and maintain
- [ ] Agent sessions start and communicate correctly

## What "Verify Existing Workflows" Means

It is NOT enough to only test the feature you changed. You must also actively use the product to confirm you haven't broken something else. This means:

1. **Navigate the app** — click through dashboard, projects, settings
2. **Check data loading** — do lists populate? Do details pages show data?
3. **Test interactions** — can you still create things, navigate, use forms?
4. **Watch for errors** — browser console, network failures, blank pages

If you find a bug unrelated to your PR, file it as a backlog task (`tasks/backlog/YYYY-MM-DD-descriptive-name.md`) and continue — but do NOT ignore it.

## Failures Block Merge

- **Staging deployment fails** → fix the deployment, do not merge
- **App doesn't load** → fix the issue, do not merge
- **Your feature doesn't work on staging** → fix the issue, do not merge
- **Existing workflow is broken** → investigate whether your PR caused it; if yes, fix it; if pre-existing, file a backlog task but still do not merge with NEW regressions
- **Cannot authenticate** → check that `SAM_PLAYWRIGHT_PRIMARY_USER` env var is set and that Playwright is posting to `https://api.sammy.party/api/auth/token-login`; if you accidentally use production (`api.simple-agent-manager.org`) the staging token will fail with `401 Invalid token`. If the env var is missing, ask the human — do not skip verification.

## Feature-Specific Verification Is Mandatory (Not Just Page Loads)

Staging verification means **exercising the actual functionality the PR changed**, not just confirming pages render. Checking that the dashboard loads after a provider fix is useless — it proves nothing about whether the fix works.

### What "Verify Your Feature" Actually Means

Match the verification to what the PR actually changes:

| PR Changes             | Required Verification                                                                |
| ---------------------- | ------------------------------------------------------------------------------------ |
| Provider/node creation | Create a node using that provider on staging, confirm it provisions and gets healthy |
| IP allocation/backfill | Create a node, confirm it gets a real IP address, confirm DNS resolves               |
| Workspace creation     | Create a workspace on a node, confirm it's accessible via `ws-*` subdomain           |
| Agent installation     | Submit a task with that agent type, confirm the agent installs and runs              |
| Chat/messaging         | Send messages in a project chat, confirm they persist and display                    |
| Task execution         | Submit a task, confirm it progresses through the lifecycle                           |
| Auth changes           | Log out and log back in, confirm the auth flow works end-to-end                      |
| API endpoint changes   | Call the affected endpoints and verify responses                                     |

### What Is NOT Acceptable as Feature Verification

- Confirming pages load (this is a regression check, not feature verification)
- Checking that navigation works
- Verifying no console errors
- "The code changes look correct"
- "Unit tests pass"
- **For browser-consumed streams (SSE / WebSocket): using `curl` to verify that
  bytes arrive on the wire.** Curl confirms the _byte stream_; only a real
  browser confirms _dispatch_ to the client-side handler (`EventSource.onmessage`
  or `WebSocket.onmessage`). A server can emit perfectly valid SSE that the
  browser parses and then silently drops because nothing is listening for the
  specific event name. See
  the retained incident lesson in this rule.
- **For browser-consumed streams that update React/query-cache state: confirming
  that a browser received a frame, but not that the receiving browser's visible
  UI converged.** If the production path can deliver the same domain event over
  multiple client sockets or hooks, tests and staging verification must exercise
  the exact socket/hook that receives the production frame and assert the
  downstream cache or DOM changes. At minimum, cover create/update/status-only
  event variants in the receiving browser without a reload.

These are baseline regression checks. They do NOT verify that the specific fix or feature works on the live environment.

### If You Cannot Verify the Feature (Credential / Config Blocker)

If the feature genuinely cannot be tested on staging (e.g., requires credentials, secrets, or infrastructure that aren't configured), you MUST:

1. **Do NOT merge.** A feature that cannot be verified cannot ship.
2. **Add a comment on the PR** explaining exactly what is missing (credential name, secret, service) and what needs to be configured.
3. **Notify the human via `request_human_input`** (SAM MCP tool) with a clear description of the blocker and what action is needed.
4. **Label the PR `needs-human-review`** so it is visible in the PR list.
5. **Stop.** The human decides whether to configure the missing piece and retry, or defer the feature.
6. Do NOT substitute page-load checks as if they verify the feature.

"Missing credentials" is never a valid reason to skip feature verification — it means the feature is **untestable**, which means it is **unshippable**. This applies even if the UI renders correctly, API endpoints respond, and unit tests pass.

#### Incident Reference

On 2026-04-26, PR #823 (SAM Agent Phase A) was merged after the agent rationalized: "End-to-end chat requires a configured Anthropic platform credential... the chat would return a graceful error." The agent verified page loads and API responses but never sent a chat message. The feature was completely broken in production (TransformStream deadlock, zero bytes streaming). The correct action was to stop and ask the human to configure the credential.

### Testing Platform-Funded AI Without a Real AI Key

A missing platform AI key is not a reason to skip verifying AI metering, daily token budgets or
monthly spending limits. On an installation without an AI Gateway (the self-host box), turn on the
test-only fake upstream (`apps/api/src/services/ai-test-upstream.ts`; reference:
`apps/www/src/content/docs/docs/reference/configuration.md`, "Test-only fake AI upstream"):

1. Deploy with the Worker var `AI_TEST_UPSTREAM_ENABLED=true`: on the box, a line in
   `deploy/selfhost/.state/secrets.env` (mode 0600, created with a NORMAL umask in a separate
   shell from any upgrade: a restrictive umask leaks into `selfhost:upgrade`'s checkout and breaks
   the key agent), then `pnpm selfhost:deploy`. Only staging/test/self-host `ENVIRONMENT`s honour it.
2. In Admin settings, set `aiProxy.directUpstreamEnabled=true`, add your **test user's id** to
   `aiProxy.testUpstreamUserIds`, and set `aiProxy.testUpstreamCostPerCallCents` (default 40).
   Only listed users are faked; everyone else keeps the real model.
3. Drive real `sam`-mode calls from a workspace of that user (or with its callback token against
   `/ai/v1/chat/completions`, `/ai/v1/responses`, `/ai/anthropic/v1/messages`). Use a catalog model
   whose output price keeps the test under the daily output budget (an Opus model: $0.40 is about
   16k output tokens). Replies contain `SAM test upstream: canned reply`.
4. The check runs before each call against spend so far: with a $1 cap, $0.40 calls make the 4th
   call return 429 `rate_limit_error` ("Administrator monthly AI spending limit reached" when the
   admin ceiling binds). $0.30 calls make the 5th the refused one.
5. Read the spend from `GET /api/usage/ai/budget` or Settings > Usage (`monthCostUsd`).
6. Clean up: reset `aiProxy.testUpstreamUserIds` and the ceiling, then delete the `secrets.env`
   line and run `pnpm selfhost:deploy --unset AI_TEST_UPSTREAM_ENABLED` (on a sealed box, deleting
   the line alone keeps the sealed value). The listed user's fake spend stays in their counters for
   the month.

An installation with an AI Gateway (staging, production) does not use the in-process fake: its
spend comes from gateway logs, which an in-process answer never reaches. Real agents make several
calls per turn, some concurrently; concurrent calls admitted before earlier spend is recorded can
each overshoot the cap by their own cost (documented behaviour), so count by spend, not by turns.

## Zero Errors During Feature Verification (ABSOLUTE)

When you exercise the feature on staging, **any error is a merge blocker**. This includes:

- API errors (4xx, 5xx) during the feature flow
- Error toasts, error banners, or error states in the UI
- Console errors related to the feature
- "Not configured" or "not available" messages
- The feature silently doing nothing when it should do something

**You do NOT get to decide that an error is "expected" or "not relevant."** If the feature errors when a user tries to use it, the feature is broken. Period.

### Banned Rationalizations

If you catch yourself thinking any of these during staging verification, STOP — you are about to ship broken code:

- "The error is expected because [infrastructure/config/tooling] isn't set up yet" → The feature isn't ready. Don't merge.
- "The config endpoint returns the right value, which is the main change" → The main change is the FEATURE. Verify the feature.
- "This will work once [X] is upgraded/configured separately" → It doesn't work NOW. Don't ship NOW.
- "I verified the components work individually" → Components working individually ≠ feature working end-to-end.

See `.claude/rules/30-never-ship-broken-features.md` for the full anti-rationalization rule and the incident that created it.

## No Self-Exemptions

- "It's just a docs change" → if you changed ANY `.ts`, `.tsx`, `.go`, or other runtime code, you verify
- "It's just a refactor with no behavior change" → prove it by verifying on staging
- "The tests pass" → tests passed for the TLS YAML bug too; staging is the real gate
- "Staging is currently broken by something else" → distinguish your changes from pre-existing issues; your PR must not make it worse
- "This is the fix for the broken staging" → that's the STRONGEST reason to verify — confirm your fix actually works

## Annotated MP4 for PRs requiring staging

Plan the recording before the live test. Include real staging evidence for backend work too.
Follow [the video guide](../../../scripts/quality/staging-video.md) for capture, privacy,
zoom, annotation, verification and the PR timeline. Keep the existing UI screenshots.
Keep the original receipt on a later head only when Secret Scan verifies that
every intervening commit changed only docs, tests or notes. Merge commits
require fresh proof.

## PR Template Checkboxes

For PRs requiring staging, the template includes mandatory staging verification checkboxes. These are not ceremonial — they represent actual verification that was performed:

- `Staging deployment green` — the installation service deploy of your branch completed (`deploy --wait` or `job --wait` exited 0)
- `Live app verified via Playwright` — you logged in and tested
- `Existing workflows confirmed working` — you checked regression items
- `New feature verified on staging` — your specific changes work live
