# SAM installer

An independent Cloudflare Worker with static assets and its own session Durable Object. It does not share SAM API, marketing scripts, data bindings, or login sessions. People deploy it into their own Cloudflare account and install SAM from it.

**Status:** A full installation is still labelled experimental. Fresh deployments are full installers; `INSTALLER_MODE=bootstrap` deploys the earlier bootstrap-only mode, which only creates an empty installation service.

You do not need GitHub to get SAM running in your Cloudflare account. Maintenance recovery is separate from SAM sign-in.

Public user instructions: [Installer guide](https://www.simple-agent-manager.org/docs/guides/installer/). Source for that guide is `apps/www/src/content/docs/docs/guides/installer.mdx`.

## Deploy your own installer

Requires Git, Node 22.23.4+ (or 24+), pnpm 9.15.9, a Cloudflare account with Workers Paid (SQLite Durable Objects), and an API token with three account permissions: Workers Scripts Edit, Account Settings Read and OAuth Client Edit (Cloudflare's API catalog calls Edit "Write", which is the name error messages also give). Serving the installer on your own domain (`BASE_DOMAIN`) also needs the zone permissions for Workers Custom Domains and Workers Routes. An already configured Worker with both OAuth secret bindings and unchanged scopes can redeploy without OAuth client-management access.

```sh
git checkout <full commit ID>   # one fixed upstream commit, never a branch; the public guide shows the current one
pnpm install --frozen-lockfile
# Supply credentials through your shell's secret manager; do not commit them.
export CLOUDFLARE_API_TOKEN
export CLOUDFLARE_ACCOUNT_ID
pnpm --filter @simple-agent-manager/installer run deploy
```

The script (`scripts/deploy.mjs`) deploys `sam-installer-self-hosted`, creates a private OAuth client if none exists, uploads its client ID/secret directly as Worker secrets, and prints the installer's address. What it decides:

| Decision                  | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Address                   | `BASE_DOMAIN` set: `https://install.<domain>` (custom domain plus a hostname route). Unset: an existing installer keeps its address, a new one uses `https://<worker>.<account subdomain>.workers.dev`.                                                                                                                                                                                                                                                                                                                                                                                     |
| Mode                      | `INSTALLER_MODE=preserve` (default): a fresh installer is `full`; an existing one keeps its mode and its consent scopes, with two exceptions: an existing full installer gains the tunnel scope its installations now need, and an existing bootstrap installer whose scopes can no longer create the installation service is moved to the current bootstrap set. `full` and `bootstrap` set the mode explicitly. Any scope change on an existing installer, those two included, must pass OAuth configuration preflight before anything is published, so it needs OAuth management access. |
| Source commit (full mode) | `GITHUB_SHA` when set, else the checked-out commit (`scripts/git-head.mjs`, read from Git's files without running `git`). It must be 40 hex characters and exist in `raphaeltm/simple-agent-manager`, where installations build from (`src/service/source-policy.ts`); otherwise the script stops before publishing. Every full deployment, including `preserve` on an existing full installer, repins to this commit.                                                                                                                                                                      |
| Prebuilt artifacts        | Off unless asked for. `ARTIFACT_BASE_URL=https://…` sets the location; unset keeps the deployed installer's value, and a new installer has none, so its installations build everything from the pinned source. `none` removes it. The manifest is not yet signed or attested (SAM idea `01M85020CSFDKQ7MP0XZRZJ515`), and installs must not pull what they cannot verify.                                                                                                                                                                                                                   |

A refused Cloudflare call names the missing permission (`ApiFailure` in `scripts/installer-target.mjs`); messages carry status and Cloudflare's numeric error codes only, never response text.

When the deployed Worker has both OAuth secret bindings and the requested scopes are unchanged, reruns preserve those secrets without calling OAuth client-management endpoints. Full enablement and scope changes on an existing Worker must configure and verify the client before publishing those requested settings. A fresh full deployment, which is the default, checks the scope catalog and OAuth management access before publishing, but creates the client only after the Worker and its assets are live: Cloudflare answers 500 to client creation while it cannot fetch the logo and policy URLs on the installer origin. A fresh bootstrap deployment (`INSTALLER_MODE=bootstrap`) has no such preflight: it publishes the Worker and its static pages first and calls the OAuth endpoints afterwards, so a refused OAuth call there leaves a published installer without sign-in, and the run fails naming the missing permission. Permission failures are not retried or silently skipped.

The waits in a deploy, all whole numbers of milliseconds. They are read before anything in the account is changed, and `intFromEnv` in `scripts/installer-target.mjs` rejects anything else: a non-numeric deadline would never be reached, and Node treats an interval above 2147483647 as 1 ms.

| Wait                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Variables (default)                                                              | Worst case with the defaults                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| The published installer answers `/health` before its client is created. Best effort: the deploy continues when the time is up.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `INSTALLER_LIVE_TIMEOUT_MS` (60000), `INSTALLER_LIVE_POLL_MS` (2000)             | 60 s plus one probe request (10 s)                                                                                           |
| Client creation is retried on a 5xx or a dropped connection. Before each retry and before giving up, the client list is read again. A client that a failed request created anyway (its secret was in the lost response, so nobody holds it; seen on staging 2026-12-01) is deleted, so two never exist at once and the next attempt or the next run starts clean. Only a client the run can prove it created is deleted: each run puts its own marker in the terms-of-service link of the clients it creates (`?deploy=<run id>`), and a client without that marker, such as one made by another deploy running at the same moment or one that existed before the run, is reported ("OAuth secret missing") and left alone. | `OAUTH_CLIENT_CREATE_TIMEOUT_MS` (90000), `OAUTH_CLIENT_CREATE_RETRY_MS` (15000) | 90 s, plus a request in flight when the time ran out, one last lookup and one deletion, each bounded by the 30 s API timeout |
| The written secrets appear in the Worker's secrets list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `OAUTH_SECRETS_VISIBLE_TIMEOUT_MS` (30000), `OAUTH_SECRETS_POLL_MS` (2000)       | 30 s plus one 30 s request                                                                                                   |

Single requests have their own limits: `INSTALLER_API_TIMEOUT_MS` (default 30000) for each Cloudflare API call, and `INSTALLER_PROBE_TIMEOUT_MS` (default 10000) for each request to the installer itself, to GitHub for the upstream commit check, and to Cloudflare's sign-in in `check-live`.

A normal first deploy finishes in seconds (staging, 2026-11-23: 8 s from publish to ready). If every wait ran to its limit, a first deploy would take about five minutes before failing.

Run one deploy of an installer at a time. Two at once can each create an OAuth client and interleave their secret writes; nothing can lock against that, so after writing the secrets the deploy lists the installer's clients and, unless there is exactly one and it is the one it wrote, stops without reporting readiness and says to `remove` the installer (with `REMOVE_OAUTH_CLIENT=true`) and deploy once.

An installer is never moved in place. Its OAuth client is registered for its address and the client's secret cannot be read back, so deploying an existing installer with a different address stops before changing anything and says to `remove` it (with `REMOVE_OAUTH_CLIENT=true`) and deploy again. A `workers.dev` installer's address is worked out from the account's current `workers.dev` subdomain on every deploy, so renaming that subdomain counts as a move too.

The installer Worker is built from the working tree, and the pinned commit is the checked-out one: uncommitted local changes to the installer are deployed under that commit's SHA.

`OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET` can override an existing client. An explicit client ID requires its private secret too; the callback must be `<installer address>/oauth/callback`. A failed secret write after client creation requires supplying or rotating the client secret before rerunning. Optional `OAUTH_REGISTRATION_TOKEN` supplies separate OAuth client-management authority when the deployment token has none (SAM's own staging and production tokens). It is used only for OAuth API calls, never Worker deployment or secrets writes, and is removed from Wrangler's environment. OAuth credentials are never printed, placed in CLI arguments, or written to disk by the script.

Preview also reads the account's `workers.dev` address and includes the exact target in the approved plan. It preserves an existing address. If the account has none, provisioning can create only the previewed, explicitly approved address and reads it back before continuing; a changed address requires a new preview. This changes an account-wide setting. Cloudflare's [create-subdomain endpoint](https://developers.cloudflare.com/api/resources/workers/subresources/subdomains/methods/update/) accepts Workers Scripts Write, already included in full-mode consent; Account Settings Write is not required for this operation. The API has no compare-and-set guard: an external administrator changing the setting between the final absence check and PUT remains a race the installer cannot eliminate. Coordinate account-wide changes during installation. Bootstrap-only mode still asks the operator to initialize a missing address. (An installer deployed without `BASE_DOMAIN` already required the account to have one.)

Private OAuth clients can only be authorized by members of the owning Cloudflare account, which is what an own-account installer needs. The scripts never change a client's visibility.

### Remove an installer

```sh
pnpm --filter @simple-agent-manager/installer run remove
```

`scripts/remove.mjs` deletes the installer Worker named by `INSTALLER_ENVIRONMENT` (default `self-hosted`) with its session storage. It never touches `sam-maintenance-…` services. The OAuth client is deleted only with `REMOVE_OAUTH_CLIENT=true`, and only the one that carries this installer's name and is registered for its address. With the Worker in place that address is the one it records. Once the Worker is gone (a second run, or one interrupted after deleting it) the address is the one a deploy with the same settings would use: `https://install.<BASE_DOMAIN>`, or the account's current `workers.dev` address. A client with the same name at any other address is listed and left alone. The default keeps the client because whether Cloudflare keeps the account tokens an installation received through that client's sign-in once the client is gone is unverified (SAM idea `01M84YHD4FZP1C6PXK6AQZMEMM`). A deploy after a removal that kept the client stops with "OAuth secret missing": delete the leftover client, or supply its rotated secret.

`pnpm --filter @simple-agent-manager/installer run check-live` (`scripts/check-live.mjs`) checks a deployed installer from outside: it answers on its address with the checked-out commit in the expected mode, and Cloudflare accepts its sign-in client and callback (Cloudflare validates both before the login page; observed 2026-11-23, and the script says so if that flow changes). The expected mode is `INSTALLER_EXPECTED_MODE`: `full` by default, which is what the documented recipe must produce; `bootstrap`; or `preserve`, which reads the mode from the Worker's settings and requires the public pages to agree. The workflow's version check passes the same value it gave the deploy as `INSTALLER_MODE`. It polls for up to `INSTALLER_READY_TIMEOUT_MS` (default 90000) every `INSTALLER_READY_POLL_MS` (default 3000) for the installer to serve the expected commit, then gives the sign-in request a window of the same length to itself, in which a 404 (that edge does not serve the new Worker yet), a 503 (OAuth secret not at that edge yet) or a 500 (a new installer's session storage not reachable yet) is retried. A readiness probe is two requests, `/health` and `/api/config`, started together. No probe or sign-in request starts once its window has ended; one that is already in flight may finish, bounded by `INSTALLER_PROBE_TIMEOUT_MS`. That is about three and a half minutes at worst. When the installer's address answers with a Cloudflare bot challenge (`cf-mitigated: challenge`, which SAM's own domains give CI runners), its public pages cannot be checked from that client: the script then checks what the Cloudflare API reports instead: the deployed Worker's commit, mode and OAuth secrets, and that the address leads to it (its custom domain, looked up by hostname and Worker because that list is paginated, and its `install.<domain>/*` route both name this Worker, or its `workers.dev` address is enabled), because a challenge is answered before a request reaches any Worker. It says that sign-in was not exercised. The staging and production deploys use this script for their version check, and set `INSTALLER_EXPECTED_ORIGIN=https://install.<BASE_DOMAIN>`: the check then fails if the Worker records any other address, instead of following whatever address it finds. The recipe installer on `workers.dev` is not challenged and gets the full check; the workflow also sets `INSTALLER_REQUIRE_PUBLIC_CHECK=true` for it, so if it ever were challenged the step would fail instead of passing on the API check, which does not exercise sign-in.

## Development

`pnpm --filter @simple-agent-manager/installer dev` serves localhost:8787. Register a development OAuth client with `http://localhost:8787/oauth/callback`, then place `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET` in gitignored `.dev.vars`. Never use production tokens in UI fixtures. Run `typecheck`, `lint`, `test`, and `build` with the same package filter.

Variables: `APP_ORIGIN` (exact origin), `SESSION_TTL_SECONDS` (60–3600, default 900), `OAUTH_SCOPES`, `SOURCE_URL`, `DOCS_URL`, `BUILD_SHA`. Deployment uses `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`; optional `BASE_DOMAIN`, `INSTALLER_ENVIRONMENT` (default self-hosted), `INSTALLER_MODE` (default preserve), `GITHUB_SHA`, `ARTIFACT_BASE_URL`, `OAUTH_REGISTRATION_TOKEN`, credential and source/docs URL overrides. Provider API origins and protocol parameters are constants, not configurable proxy destinations. Installer authority budgets: `OAUTH_CLEANUP_RESERVE_SECONDS` (default 180), `MIN_PROVISION_SECONDS` (default 120), and `PROVISION_TIMEOUT_SECONDS` (default 240), each 30–3600 seconds. Short grants or insufficient remaining time are rejected before provisioning; mutation work has a separate deadline from cleanup.

## Repository deployment

`deploy-installer.yml` only runs in `raphaeltm/simple-agent-manager`. Pushes changing `apps/installer/**`, `packages/ui/src/brand/**` or `packages/ui/src/glass/**`, or the copied www font/favicon/mascot sources on `main` deploy production; branch pushes deploy nothing (the staging installer's pinned commit is what a new takeover approves). Staging is deployed by manual dispatch from any branch; production dispatch is restricted to main. Workflow-only/docs-only changes do not automatically deploy. It uses existing GitHub `staging`/`production` secrets `CF_API_TOKEN`, `CF_ACCOUNT_ID`, and variable `BASE_DOMAIN`. The workflow stops when `BASE_DOMAIN` is not set: its installer is only ever served at `install.<BASE_DOMAIN>`, although the deploy command itself would fall back to `workers.dev`. It does not invoke the main SAM deployment. Manual dispatch offers `mode: preserve | bootstrap | full`, defaulting to `preserve`. Automatic pushes (main, so production) use the environment variable `INSTALLER_MODE` when it is set and otherwise preserve the deployed mode/scopes. A dispatch uses its `mode` input. Optional environment secret `OAUTH_REGISTRATION_TOKEN` supplies OAuth registration authority the deployment token lacks.

Staging dispatches first upload a temporary bootstrap Worker and check its health, its refusal of an anonymous visitor and the owner handoff, then delete it (`scripts/staging-smoke.ts`). That check waits up to `INSTALLER_SMOKE_READY_TIMEOUT_MS` (default 120000) for the new Worker to answer on `workers.dev`, polling every 2 seconds, and then gives the claim and the landing request `INSTALLER_SMOKE_SETTLE_TIMEOUT_MS` (default 30000) each to stop reaching an edge that does not serve it yet. Its requests and waits each take no more than the time left in their window, and no request starts once a window has ended, so a run that fails there takes at most about three minutes longer.

Staging dispatches also execute the deploy command from the public guide with no domain, mode or commit supplied, under the installer name `sam-installer-recipe-check`: `remove`, `deploy`, `check-live`, then `remove` again. It differs from a self-hoster's run in three ways: it deploys the dispatched commit instead of the commit the published guide names, it sets `INSTALLER_ENVIRONMENT` for the separate name, and it passes `OAUTH_REGISTRATION_TOKEN` because the staging deployment token cannot manage OAuth clients. Dispatching with `keep_recipe_installer` leaves that installer in place for a manual check; the next staging dispatch removes it.

## Security and lifecycle

Authorization codes use state and PKCE. The server stores tokens in an isolated expiring DO session, never localStorage. Browser gets a random HttpOnly session cookie. Account IDs are constrained to the provider's authorized account list; jobs bind to one account and use stable generated resource names. No arbitrary API proxy or arbitrary callback destination exists. Callback consumption precedes exchange. Sessions expire on access and via alarm, with best-effort token revocation on disconnect/handoff/expiry. Cloudflare authorization can also be revoked in the owner's profile.

The user-owned Worker accepts a short-lived, one-use claim by POST from the exact installer origin. Before submitting, the browser generates a separate recovery credential and asks the owner to save it. The maintenance coordinator stores its hash and issues an independent owner session; the saved credential works after the installer session expires. Recovery login replaces the previous active maintenance session. Replacement uses prepare → save → confirm: the old credential remains valid until confirmation, so a lost response does not remove the owner's recovery path.

Handoff removes the installer's OAuth and deployment-credential copies but retains the bounded claim record until the original installer expiry to permit retries. Access expiry is checked on every request. Cleanup and revocation are attempted on disconnect and expiry; provider failures can delay cleanup, so session expiry is not a guaranteed physical deletion or revocation deadline. No central refresh token is retained. If cleanup outlives the grant, expired credential/claim secrets are removed while a nonsecret token-ID journal and cleanup receipt remain. Reconnect with an authorized grant for the same account and use **Finish cleanup**; transferred service authority is preserved. The browser retains only the nonsecret receipt/account reference in tab session storage, never OAuth or deployment tokens.

In bootstrap mode, no ongoing Cloudflare deployment credential is transferred. Full mode creates separate deployment, runtime, and storage principals and transfers authority to the user-owned service. It must prove derived credentials remain usable after bootstrap revocation before claiming independence. Installation credentials pass through the installer's server-side session before transfer.

Experimental full-mode builds preserve the approved SAM checkout and full Git history in the installation's R2 storage as a content-addressed bundle. An immutable manifest binds its commit, tree, byte count and SHA-256 digest. Same-source retries restore and verify those saved bytes instead of cloning SAM from upstream again; a new installation of the same commit restores the verified copy from the shared build cache when one exists. Toolchain and dependency downloads can still need network access. A changed or missing accepted bundle stops recovery rather than silently selecting different source. Updates require an ahead, compatible upstream release and a fresh explicit approval; same-source resume retains its recorded validation proof. These source-preservation and update paths still require real installation validation.

The approved source and its build dependencies are trusted deployment code. The account-owned builder holds deployment authority and is not a security boundary against malicious build scripts. Review the source and dependency changes before approving an update.

The builder does not compile Codex. Like SAM's own CI deploy, it stages SAM's published Codex runtime archive, whose SHA-256 and byte size are pinned in the approved source, and installs the reviewed runtime installer from that checkout rather than any downloaded script (`scripts/deploy/prepare-codex-runtime-artifact.sh`). The engine then re-derives the archive digest and size from the staged bytes and stops unless the VM agent, its embedded installer, the API download route and both deploy scripts all pin the same archive (`verifyPublisherRuntime()` in `scripts/deploy/installer-engine-runtime.ts`). It records that receipt as `installer/jobs/<job>/codex-trust.json` in the installation's storage. The VM-agent release is the content-derived release of `packages/vm-agent`, which includes those pins.

Builds reuse verified outputs (`scripts/deploy/installer-build-cache.mjs`). The cache lives under `installer-cache/` in the installation's Pulumi state bucket, which the installation's storage credential can already reach and the deployed SAM runtime cannot write. Because that bucket outlives a single installation, it uses two trust anchors:

- VM-agent and CLI binaries are reused only across retries and resumes of the same installation. Their manifests carry an HMAC keyed from that installation's private Pulumi passphrase (never written to disk), and the manifest's location is derived from the same key. Entries written by any other installation, or by anyone holding an old storage credential, are ignored and rebuilt.
- The approved source bundle is shared across installations of the same account and domain. Its manifest only locates bytes: the restore checks the bundle's size and SHA-256, then accepts only a repository whose approved commit hash yields the expected tree and that carries no extra refs.

Container images are reused the same way SAM's Actions deploy reuses them (`scripts/deploy/container-image-reuse.ts`): an image whose Dockerfile, copied files and network-installed packages are all unchanged is deployed by its existing digest, with no build, push or rollout. An installation adds one condition (`scripts/deploy/installer-engine-images.ts`): the registry must still serve exactly the digest named in a receipt this installation stored when it pushed the image. Receipts are entries of this cache, under the first trust anchor above. The registry tag alone is not enough, because the deployed SAM runtime's token can write the account's container registry. A missing or invalid receipt, a missing image or another digest builds the image again and replaces both; a failed or cancelled rollout also gets a fresh image. If the inputs cannot be keyed or the registry or cache cannot be read, Wrangler builds the image. A takeover and legacy CI never reuse images this way.

In staging mode only (`src/service/staging-mode.ts`), an image may also be reused when nothing but outside packages (apt, npm, PyPI, fetched URLs) has changed, if its build started less than 24 hours ago (`DEFAULT_STAGING_IMAGE_MAX_AGE_MS`; the engine reads `CONTAINER_IMAGE_STAGING_MAX_AGE_MS`, which can only shorten it and which the service does not set). A security fix in an outside package can therefore reach a staging installation up to a day later. The strict match is tried first. The Dockerfile, copied files and their modes, VM-agent binaries and build flags must still be unchanged, and the digest and failed-rollout checks above still apply. A second receipt holds the build time. Every build clears it first and stores it after the push, so a newer build of the same inputs replaces it and reusing an image never extends its age. If a deploy cannot key the inputs, Wrangler builds the image and the receipt stays, so the next staging deploy can return to the recorded image until it is 24 hours old. A missing, invalid or future build time builds the image. Builds keep that receipt current in either mode, but only staging mode reads it, so the first job requested after it is turned off follows the strict rule again. The job's `container-images` event names the rule and the image's age.

Every hit is also checked against its recorded size and SHA-256 before use. A miss, a storage error, an invalid MAC, a mismatch or a modified input tree builds normally instead, so the cache can only save time, never fail an install. Storage credentials exist on disk only for the duration of one request.

### Prebuilt artifacts

Prebuilt artifacts are opt-in (see the deploy table above). When the installer Worker has `ARTIFACT_BASE_URL` (an https URL; the deploy workflow sets it from the GitHub Environment variable `INSTALLER_ARTIFACT_BASE_URL`, and passes `none` when that variable is unset), the builder reads `<base>/sam-installer-artifacts.json`. It places the published VM-agent outputs whose content key (agent release, build date, `go version`) matches its own, and copies each published container image whose build inputs hash to the same key into the account registry with `crane`, deploying it by digest (`scripts/deploy/installer-engine-prebuilt.ts`). Every file is accepted only with the manifest's size and SHA-256, and every image only when the registry reports the published digest. Anything missing, malformed or mismatched is built as usual.

SAM's daily release attaches these artifacts (`.github/workflows/installer-artifacts.yml`, staged by `scripts/deploy/installer-engine-publish.ts`), and SAM's own production installer is configured, through that Environment variable, to use `https://github.com/raphaeltm/simple-agent-manager/releases/latest/download`. Keys follow content, not commits, so a newer installer still matches the latest release until the VM agent, a Dockerfile or a copied file changes. To backfill an existing tag, run **Installer Artifacts** with that tag. Versioned releases (`cut-version.yml`) are never marked latest, so the latest release stays the newest Daily one whichever update channel an installation follows.

The builder runs on a `standard-4` container (4 vCPU, 12 GiB). `BUILDER_INSTANCE` on the maintenance Worker overrides it with `standard-1` to `standard-4`.

Created resources are retained. No automatic uninstall or database rollback is promised. The installer Worker keeps application observability disabled to avoid persisting callback URLs. The installation service in the owner's account has Workers Logs on; it logs structured lines only (failed source reads by check, status and GitHub rate-limit headers), never tokens or response bodies. Anyone who can deploy Workers in the account that hosts an installer can change its code.

Maintenance-only variables are `OWNER_SESSION_TTL_SECONDS` (default 86400; accepted 60–2592000), `OWNER_RECOVERY_WINDOW_SECONDS` (default 900; maximum 86400), `OWNER_RECOVERY_MAX_ATTEMPTS` (default 10; maximum 100), and `OWNER_ROTATION_TTL_SECONDS` (default 900; maximum 3600). Real provisioned services require browser-generated recovery through `CLIENT_RECOVERY_REQUIRED=true`. These belong to the user-owned Worker, not the installer. `BOOTSTRAP_OWNER_EMAIL` is an API Worker secret for experimental full installs: only that provider-verified identity can establish the first administrator. Election completion is recorded atomically and survives later owner account changes; ordinary authorization and suspension checks then apply. Preserve it across updates; `SETUP_TOKEN` separately authorizes initial provider configuration.

With `BASE_DOMAIN`, deployment adds a hostname-specific `install.${BASE_DOMAIN}/*` Worker route alongside the custom domain, so SAM’s wildcard API route cannot intercept installer traffic. The staging workflow also provisions a temporary bootstrap Worker, checks anonymous rejection and authenticated ownership handoff, and deletes it in a finally block. This check uses the deployment token; it does not substitute for real OAuth consent verification.

## Brand assets

The homepage, installer and maintenance service consume the shared Astro markup and
brand styles in `packages/ui/src/brand/`, alongside `packages/ui/src/glass/`.
`scripts/build-scene.mjs` prepares the shared floor renderer, font and mascot and
builds the installer's Astro pages into `site-static/`. It also embeds the compiled
maintenance shell, styles, font and theme scripts into generated
`src/maintenance-brand.generated.ts`. Generated outputs are not hand-maintained.

All sharing happens at build time. The deployed installer and user-owned
maintenance Worker do not fetch brand components from the marketing site or SAM;
the installer remains independently deployable from this monorepo. There are no
manual asset-copy refresh steps.

## Installation service source

The user-owned installation ("maintenance") service is ordinary TypeScript in
`src/service/`: the owner coordinator (`coordinator.ts`), its job actions
(`jobs.ts`, `update-flow.ts`), its alarm (`job-watch.ts`), the owner page (below), the builder Durable Object (`builder.ts`)
and the upstream source policy they share. It is typechecked, linted and
unit-tested with the rest of the installer. `scripts/build-service.mjs` (run by
`build-scene.mjs`) bundles `src/service/index.ts` with esbuild into one
self-contained ES module, written to the generated
`src/maintenance-service.generated.ts`; `provision.ts` uploads that module as
`worker.js`. The bundle is deterministic and exports `default`,
`MaintenanceCoordinator` and `InstallationBuilder`
(`tests/service-bundle.test.ts`). The builder container's Node supervisor
(`builder-supervisor.ts`) stays source text, because the container runs it with
`node -e`.

### Owner page

The owner page is a shell with four tabs (`owner-page.ts`): Overview (`panel.ts`),
Source (`repo-page.ts`), Agents (`agent-page.ts`) and Settings. The page's script
(`client-script.ts`, hash-pinned in the CSP like every script here) loads each
section from `GET /sections/<name>` with `X-SAM-Section: 1` and refreshes only the
visible one; without that header the same URL renders the whole page, which is the
no-JavaScript path. The CSP's `connect-src 'self'` allows exactly those requests.

Views read stored state only: the builder's stored job (`GET /job`, served outside
the builder's queue), the manifest, the internal repo record, the audit log, the
queue, the trust setting and staging mode. So `MaintenanceCoordinator.fetch` serves
`GET /`, `GET /sections/*` and `GET /health` outside its request queue. The queue
serialises handlers that read storage, call out (the builder, Cloudflare, GitHub)
and then write; a view's only writes have no call between their read and their write
(arming the alarm, pruning expired audit entries), which Durable Object input gates
already make atomic. A view therefore cannot break a queued handler's ordering, and
a slow mutation cannot hold a view up (`tests/owner-page.test.ts`).

The live work views used to trigger runs in the coordinator alarm (`job-watch.ts`):
every `JOB_WATCH_SECONDS` (default 30) while the requested job is unsettled, it
accepts it, records its success and runs the self-update; the internal repo routine
runs when it is due (`repoAlarmAt`, `alarm-schedule.ts`), and other firings do the
light repo refresh (`refreshInternalRepo`). An owner's visit brings the alarm forward
when a job looks unsettled or the repo record is stale.

### Self-update and version

`build-service.mjs` stamps each bundle with its own content hash
(`src/service/version.ts`): the SHA-256 of the bundle text with the version
placeholder in place replaces that placeholder. `GET /health` reports it as
`version`, and anyone holding the bytes can check it (`verifyServiceBundle`).

`provision.ts` uploads the service once. After that the service updates itself:

1. When the deploy engine succeeds, the builder container's supervisor runs the
   deployed commit's `scripts/service-artifact.mjs` with no credentials in its
   environment, within `SERVICE_BUNDLE_BUILD_SECONDS` (default 300). A source
   without that script reports `unavailable`.
2. Before stopping the completed container, the builder fetches the bundle over
   the private container port, checks its size (`SERVICE_BUNDLE_MAX_BYTES`, default
   and ceiling 10 MiB), SHA-256 and self-hash, and stores it in the service's
   private `BUILDER_ARTIFACTS` bucket (`builder-bundle.ts`).
3. When the coordinator next reconciles that job (its alarm, which checks an
   unsettled job every `JOB_WATCH_SECONDS`, default 30, `job-watch.ts`; or a job
   action) and it is the owner-approved job and completed, it reads the stored bundle,
   checks it against the builder's record, and uploads it over its own Worker
   with the service's deployment token (`self-update.ts`). The upload keeps every
   var and secret (`keep_bindings`), re-declares the same Durable Object and R2
   bindings, and sends no migrations. A change to the Durable Object classes must
   add a migration to both uploads (`script-upload.ts`).
4. It updates at most once per job. Uploading restarts the service, so it records
   the attempt first and confirms it from its own running version, retrying an
   unconfirmed upload up to `SERVICE_UPDATE_MAX_ATTEMPTS` times (default 3). A
   failure never fails the deploy; the service page shows it, and the next
   successful deploy tries again.

No request names the code, commit or storage key a self-update uses.
A staging-mode agent deploy (`src/service/staging-mode.ts`) never updates the service: it
may build an older or agent-written commit, and that code must not become the service that
holds the owner's credentials and agent trust. Its update record says `skipped`.

To roll back a self-update, use the versions Cloudflare keeps for every Worker:
in the dashboard open Workers & Pages, select the `sam-maintenance-…` service,
open Deployments and roll back to the previous version, or run
`wrangler rollback --name sam-maintenance-…` with that account's credentials.
Rolling back changes code only; vars, secrets, bindings and the service's stored
state stay as they are.

### Internal repo

A configured service keeps its own Cloudflare Artifacts repo,
`<INSTALLATION_ID>-source` in the `default` namespace (`internal-repo.ts`), using
its deployment token (`CF_API_TOKEN`; the token plan requests Artifacts Read and
Write only where the account offers them, `src/credentials.ts`).

- **Creation and fill** (`repo-sync.ts`, `refreshInternalRepo`): the coordinator
  alarm probes the repo (an owner's visit brings the alarm forward when the stored
  record is stale; the page itself only reads); only a repo Cloudflare reports missing (404,
  code 10200) is created, empty (`createInternalRepo`, `POST /repos`), and recorded
  `filling`. Cloudflare's REST import is not used: it answers HTTP 413, error 10402
  ("exceeded the 40MB import limit") for SAM `main` at any depth, even `depth: 1`
  (measured 2026-12-13). The fill is an ordinary sync job (below) whose internal
  branch is empty, so it pushes GitHub `main`'s whole first-parent history from the
  root commit: complete and non-shallow, as the builder's source restore requires
  (`installer-source-cache.mjs`). SAM `main`
  (3,752 first-parent commits, 117k objects, about 497 MiB packed on 2026-12-13)
  filled locally in 150 s. A fill that stops (deadline, deployment, refused push)
  resumes from the internal branch after `INTERNAL_REPO_FILL_RETRY_MINUTES`
  (default 10) when it moved, or an hour when it did not; **Check again** resumes it
  at once. The page shows "Filling internal repo: N of M commits" (first-parent
  commits, reported by the job). The repo becomes `ready` when a sync completes.
  Records from the import era (`importing`, `failed`, or `unavailable` after an
  HTTP 413) are re-checked on the next alarm or **Check again** and filled.
- **Fallback:** a missing token, a 401/403 (no permission) or an unknown route (no
  Artifacts) records `unavailable` with the reason. The page shows "Internal repo
  unavailable: <reason>" and builds use GitHub. Nothing fails because Artifacts is
  missing.
- **Sync** (`builder-sync.ts`, `sync-supervisor.ts`): daily
  (`SOURCE_SYNC_INTERVAL_HOURS`, default 24, from the coordinator's alarm) and on
  **Sync now**, a container job on the builder's separate `source-sync` instance
  fetches GitHub `main` (the internal branch only when GitHub's history lacks its
  head) and fast-forwards the internal one. An internal `main` rewritten off GitHub's
  line is moved back from the last shared commit; one that shares no history with
  GitHub's is **refilled** in pushes: from the furthest other internal branch still on
  GitHub's line (git push leaves out what it holds), else from the root. The page says
  "GitHub main's history was rewritten; refilling" when the internal main was still the
  last synced commit, and otherwise that the internal main was replaced (recorded as a
  repair). A fill or refill keeps its own retry schedule: build checks, integrity checks
  and agents do not restart it early; the alarm and **Check again** do. An attempt that
  pushed nothing waits an hour, so a fill that cannot advance does not loop. Agent-written
  objects fetched for this comparison are fsck-checked. Artifacts caps
  a push at 64 MiB and 50,000 objects, so a larger gap is **split** into first-parent
  pushes within `SOURCE_SYNC_MAX_PUSH_BYTES` (default 48 MiB) and
  `SOURCE_SYNC_MAX_PUSH_OBJECTS` (default 40,000). One first-parent step can exceed
  that by itself (SAM's commit 76ebfeb9 adds 81 MB of screenshots): its blobs are
  pushed first in batches on a temporary `sam-internal-fill` branch, and the step
  goes in the same push as a closing commit whose parents are the last batch and
  the step, so git leaves the batched blobs out; the branch is then deleted. Only a
  single file over the budget fails `commit-too-large`. Each push is kept, so a sync
  stopped by its deadline (`SOURCE_SYNC_MAX_SECONDS`, default 900) resumes next time.
  Throughput: one push carries up to 48 MiB, far above SAM's daily change; a full
  fill of about 500 MB is 11 to 15 pushes (150 s locally; GitHub download and
  Artifacts upload dominate in a container, and a fill longer than one job's
  deadline continues ten minutes later). A write token (job deadline + 2 min) is minted per job and revoked when
  it ends. The coordinator never runs a sync during a deployment and cancels one
  before starting a deployment, so at most one container runs.
- **Builds** (`selectBuildSource`): when the internal repo holds the approved
  commit, the builder verifies `installer-protocol.json` and the entrypoints there,
  mints a read token (`SOURCE_READ_TOKEN_SECONDS`, default 1800) and passes
  `SAM_SOURCE_REMOTE` and `SAM_SOURCE_TOKEN` to the container. The clone
  (`scripts/deploy/installer-source-cache.mjs`) sends the token only as a git
  `http.<remote>.extraHeader` set through `GIT_CONFIG_*` environment variables;
  the supervisor deletes it before the engine runs, and the builder revokes it once
  the container reports prepared source; a revocation Cloudflare does not confirm
  keeps the token ID and is retried. If the internal clone itself fails, the same pinned commit is cloned from GitHub without the header. A repo that lacks the commit (it lags GitHub,
  or the commit is not on `main`, such as a staging installer's branch commit), or
  no usable repo, means GitHub, as before, and the coordinator starts a sync for a
  lagging repo. While the internal repo only mirrors GitHub, a first build from it
  also asks GitHub whether it knows the commit (a HEAD of the protocol file), so an
  internal-only commit is refused. In staging mode (`src/service/staging-mode.ts`) an
  agent deploy skips that question and the forward-only comparison, so any commit in
  the internal repo builds; the protocol file is still read at the commit. The
  latest-release update for the owner is unchanged.

## In-account build policy

The account-owned builder only produces installation artifacts. Tests, lint and
standalone typechecks belong in repository CI for the pinned source commit, never
in the user's Cloudflare build. Local installer `lint`, `typecheck`, `test` and
`build` commands remain developer validation steps. The last paid cold build
failed in Codex adapter tests before reaching later build stages; a successful
cold build is still unproven. Another paid cold build requires explicit cost
approval; a static installer staging deploy does not establish full-install proof.

### Agent API live check

`scripts/agent-api-smoke.ts` checks the installation service's agent API with a real SAM workload identity token against a throwaway bootstrap service on the staging account, and always deletes it. GitHub runners cannot get a SAM token, so an agent runs it from a SAM chat with `exec_with_secrets` (staging `CF_TOKEN` and `CF_ACCOUNT_ID`, `oidc.audience` set to the throwaway service's `workers.dev` URL, and `AGENT_SMOKE_NAME`); the script's header has the exact call. The agent API itself is described in the [installer guide](https://www.simple-agent-manager.org/docs/guides/installer/).
