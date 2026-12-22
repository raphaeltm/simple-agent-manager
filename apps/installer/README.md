# SAM installer prototype

An independent Cloudflare Worker with static assets and its own session Durable Object. It does not share SAM API, marketing scripts, data bindings, or login sessions.

**Preview status:** The hosted deployment may still run the earlier bootstrap prototype; check its displayed source revision. This branch adds durable owner recovery to the default bootstrap-only mode. It does not enable full installation by default.

**Experimental full mode:** Source-gated installation and update machinery is under development. It has not completed authenticated end-to-end OAuth, credential-revocation, and full in-account build validation. Do not treat it as a supported installer or infer hosted availability from this source. Use the established self-hosting guide for a complete SAM installation. Fresh deployments start in bootstrap mode. The ordinary deployment command preserves the currently deployed mode and consent scopes; it does not enable full mode on a bootstrap deployment.

You do not need GitHub to get SAM running in your Cloudflare account. Signing in afterwards requires a configured GitHub, GitLab or Google provider; SAM has no email login. Maintenance recovery is separate from SAM sign-in.

Public user instructions: [Installer guide](https://www.simple-agent-manager.org/docs/guides/installer/). Source for that guide is `apps/www/src/content/docs/docs/guides/installer.mdx`.

## Deploy your own installer

Requires Node 22.23.4+ (or 24+), pnpm 9.15.9, a Cloudflare account with Workers Paid (SQLite Durable Objects), an active domain in that account, and a deployment token with Account Settings Read, Workers Scripts Write/Edit, and the zone permissions needed for Workers Custom Domains and Workers Routes. Creating an OAuth client or changing its consent scopes also requires OAuth Client Read/Write. An already configured Worker with both OAuth secret bindings and unchanged scopes can redeploy without OAuth client-management access. Use the smallest account/zone scope possible and consult Cloudflare's current permission names.

```sh
pnpm install --frozen-lockfile
# Supply credentials through your shell's secret manager; do not commit them.
export CLOUDFLARE_API_TOKEN
export CLOUDFLARE_ACCOUNT_ID
export BASE_DOMAIN=example.com
pnpm --filter @simple-agent-manager/installer run deploy
```

The script deploys `sam-installer-self-hosted` at `https://install.example.com`, creates a private OAuth client if none exists, and uploads its client ID/secret directly as Worker secrets. It reads the deployed Worker settings before choosing a capability mode:

| `INSTALLER_MODE`     | Behavior                                                                                                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preserve` (default) | Keep the existing bootstrap/full mode and exact consent scope set. A fresh Worker starts in bootstrap mode.                                                                                         |
| `bootstrap`          | Remove `INSTALL_SOURCE_COMMIT` and use bootstrap consent scopes. An existing scope change must pass OAuth configuration preflight.                                                                  |
| `full`               | Explicit experimental opt-in. Validate the live scope catalog, configure and verify the private client's expanded consent, then pin `INSTALL_SOURCE_COMMIT` to the exact 40-character `GITHUB_SHA`. |

Every effective full-mode deployment, including `preserve` on an existing full deployment, pins installation source to that deployment's `GITHUB_SHA`. Full mode remains unverified until the authenticated staging installation, update, and credential-lifecycle checks pass; this switch is not proof those checks have passed.

When the deployed Worker has both OAuth secret bindings and the requested scopes are unchanged, reruns preserve those secrets without calling OAuth client-management endpoints. For fresh bootstrap deployments, approved static assets can deploy before OAuth setup fails; the command still exits unsuccessfully and does not claim readiness. Full enablement and scope changes on an existing Worker must configure and verify the client before publishing those requested settings. A fresh full-mode deployment checks the scope catalog and OAuth management access before publishing, but creates the client only after the Worker and its assets are live: Cloudflare rejected client creation while the logo and policy URLs on the installer origin were not served yet. Permission failures are not silently skipped.

`OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET` can override an existing client. An explicit client ID requires its private secret too; the callback must be `https://install.example.com/oauth/callback`. A failed secret write after client creation requires supplying or rotating the client secret before rerunning. Optional `OAUTH_REGISTRATION_TOKEN` supplies separate OAuth client-management authority when an operator already has that managed credential. It is used only for OAuth API calls, never Worker deployment or secrets writes, and is removed from Wrangler's environment. It is not a required deployment secret. OAuth credentials are never printed, placed in CLI arguments, or written to disk by the script.

Full-mode preview also reads the account's `workers.dev` address and includes the exact target in the approved plan. It preserves an existing address. If the account has none, provisioning can create only the previewed, explicitly approved address and reads it back before continuing; a changed address requires a new preview. This changes an account-wide setting. Cloudflare's [create-subdomain endpoint](https://developers.cloudflare.com/api/resources/workers/subresources/subdomains/methods/update/) accepts Workers Scripts Write, already included in full-mode consent; Account Settings Write is not required for this operation. The API has no compare-and-set guard: an external administrator changing the setting between the final absence check and PUT remains a race the installer cannot eliminate. Coordinate account-wide changes during installation. Bootstrap-only mode still asks the operator to initialize a missing address.

Private OAuth clients can only be authorized by members of the owning Cloudflare account. Public promotion is self-serve: supply the client name, logo, client URL and scopes, verify the client URL's domain with a DNS TXT record, then change visibility to public. This is not an approval queue. Promotion is permanent and is intentionally not automated. See Cloudflare's [OAuth client setup](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/).

## Development

`pnpm --filter @simple-agent-manager/installer dev` serves localhost:8787. Register a development OAuth client with `http://localhost:8787/oauth/callback`, then place `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET` in gitignored `.dev.vars`. Never use production tokens in UI fixtures. Run `typecheck`, `lint`, `test`, and `build` with the same package filter.

Variables: `APP_ORIGIN` (exact origin), `SESSION_TTL_SECONDS` (60–3600, default 900), `OAUTH_SCOPES`, `SOURCE_URL`, `DOCS_URL`, `BUILD_SHA`. Deployment uses `BASE_DOMAIN`, `INSTALLER_ENVIRONMENT` (default self-hosted), `INSTALLER_MODE` (default preserve), `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`; optional `OAUTH_REGISTRATION_TOKEN`, credential and source/docs URL overrides. Full mode also requires immutable `GITHUB_SHA`. Provider API origins and protocol parameters are constants, not configurable proxy destinations. Hosted authority budgets: `OAUTH_CLEANUP_RESERVE_SECONDS` (default 180), `MIN_PROVISION_SECONDS` (default 120), and `PROVISION_TIMEOUT_SECONDS` (default 240), each 30–3600 seconds. Short grants or insufficient remaining time are rejected before provisioning; mutation work has a separate deadline from cleanup.

## Repository deployment

`deploy-installer.yml` only runs in `raphaeltm/simple-agent-manager`. Pushes changing `apps/installer/**`, `packages/ui/src/brand/**` or `packages/ui/src/glass/**`, or the copied www font/favicon/mascot sources on `main` deploy production; branch pushes deploy nothing (the staging installer's pinned commit is what a new takeover approves). Staging is deployed by manual dispatch from any branch; production dispatch is restricted to main. Workflow-only/docs-only changes do not automatically deploy. It uses existing GitHub `staging`/`production` secrets `CF_API_TOKEN`, `CF_ACCOUNT_ID`, and variable `BASE_DOMAIN`. It does not invoke the main SAM deployment. Both environments create private OAuth clients; public promotion is a separate operator action. Manual dispatch offers `mode: preserve | bootstrap | full`, defaulting to `preserve`. Automatic pushes (main, so production) use the environment variable `INSTALLER_MODE` when it is set and otherwise preserve the deployed mode/scopes; production leaves it unset. A dispatch uses its `mode` input, so a staging full-install proof dispatches with `mode: full`. `full` is an explicit staging-proof opt-in and must not be treated as validated hosted availability. Optional environment secret `OAUTH_REGISTRATION_TOKEN` can supply existing managed OAuth registration authority; no new secret is mandatory.

## Security and lifecycle

Authorization codes use state and PKCE. The server stores tokens in an isolated expiring DO session, never localStorage. Browser gets a random HttpOnly session cookie. Account IDs are constrained to the provider's authorized account list; jobs bind to one account and use stable generated resource names. No arbitrary API proxy or arbitrary callback destination exists. Callback consumption precedes exchange. Sessions expire on access and via alarm, with best-effort token revocation on disconnect/handoff/expiry. Cloudflare authorization can also be revoked in the owner's profile.

The user-owned Worker accepts a short-lived, one-use claim by POST from the exact installer origin. Before submitting, the browser generates a separate recovery credential and asks the owner to save it. The maintenance coordinator stores its hash and issues an independent owner session; the saved credential works after the hosted session expires. Recovery login replaces the previous active maintenance session. Replacement uses prepare → save → confirm: the old credential remains valid until confirmation, so a lost response does not remove the owner's recovery path.

Handoff removes hosted OAuth and deployment-credential copies but retains the bounded claim record until the original installer expiry to permit retries. Access expiry is checked on every request. Cleanup and revocation are attempted on disconnect and expiry; provider failures can delay cleanup, so session expiry is not a guaranteed physical deletion or revocation deadline. No central refresh token is retained. If cleanup outlives the grant, expired credential/claim secrets are removed while a nonsecret token-ID journal and cleanup receipt remain. Reconnect with an authorized grant for the same account and use **Finish cleanup**; transferred service authority is preserved. The browser retains only the nonsecret receipt/account reference in tab session storage, never OAuth or deployment tokens.

In default mode, no ongoing Cloudflare deployment credential is transferred. Experimental full mode creates separate deployment, runtime, and storage principals and transfers authority to the user-owned service. It must prove derived credentials remain usable after bootstrap revocation before claiming independence. Installation credentials initially pass through the hosted bootstrap service; this is not a credentials-never-reach-us design.

Experimental full-mode builds preserve the approved SAM checkout and full Git history in the installation's R2 storage as a content-addressed bundle. An immutable manifest binds its commit, tree, byte count and SHA-256 digest. Same-source retries restore and verify those saved bytes instead of cloning SAM from upstream again; a new installation of the same commit restores the verified copy from the shared build cache when one exists. Toolchain and dependency downloads can still need network access. A changed or missing accepted bundle stops recovery rather than silently selecting different source. Updates require an ahead, compatible upstream release and a fresh explicit approval; same-source resume retains its recorded validation proof. These source-preservation and update paths still require real installation validation.

The approved source and its build dependencies are trusted deployment code. The account-owned builder holds deployment authority and is not a security boundary against malicious build scripts. Review the source and dependency changes before approving an update.

The builder does not compile Codex. Like SAM's own CI deploy, it stages SAM's published Codex runtime archive, whose SHA-256 and byte size are pinned in the approved source, and installs the reviewed runtime installer from that checkout rather than any downloaded script (`scripts/deploy/prepare-codex-runtime-artifact.sh`). The engine then re-derives the archive digest and size from the staged bytes and stops unless the VM agent, its embedded installer, the API download route and both deploy scripts all pin the same archive (`verifyPublisherRuntime()` in `scripts/deploy/installer-engine-runtime.ts`). It records that receipt as `installer/jobs/<job>/codex-trust.json` in the installation's storage. The VM-agent release is the content-derived release of `packages/vm-agent`, which includes those pins.

Builds reuse verified outputs (`scripts/deploy/installer-build-cache.mjs`). The cache lives under `installer-cache/` in the installation's Pulumi state bucket, which the installation's storage credential can already reach and the deployed SAM runtime cannot write. Because that bucket outlives a single installation, it uses two trust anchors:

- VM-agent and CLI binaries are reused only across retries and resumes of the same installation. Their manifests carry an HMAC keyed from that installation's private Pulumi passphrase (never written to disk), and the manifest's location is derived from the same key. Entries written by any other installation, or by anyone holding an old storage credential, are ignored and rebuilt.
- The approved source bundle is shared across installations of the same account and domain. Its manifest only locates bytes: the restore checks the bundle's size and SHA-256, then accepts only a repository whose approved commit hash yields the expected tree and that carries no extra refs.

Every hit is also checked against its recorded size and SHA-256 before use. A miss, a storage error, an invalid MAC, a mismatch or a modified input tree builds normally instead, so the cache can only save time, never fail an install. Storage credentials exist on disk only for the duration of one request.

### Prebuilt artifacts

When the installer Worker has `ARTIFACT_BASE_URL` (an https URL; the deploy workflow sets it from the GitHub Environment variable `INSTALLER_ARTIFACT_BASE_URL`), the builder reads `<base>/sam-installer-artifacts.json`. It places the published VM-agent outputs whose content key (agent release, build date, `go version`) matches its own, and copies each published container image whose build inputs hash to the same key into the account registry with `crane`, deploying it by digest (`scripts/deploy/installer-engine-prebuilt.ts`). Every file is accepted only with the manifest's size and SHA-256, and every image only when the registry reports the published digest. Anything missing, malformed or mismatched is built as usual.

SAM's daily release attaches these artifacts (`.github/workflows/installer-artifacts.yml`, staged by `scripts/deploy/installer-engine-publish.ts`), so the canonical installer uses `https://github.com/raphaeltm/simple-agent-manager/releases/latest/download`. Keys follow content, not commits, so a newer installer still matches the latest release until the VM agent, a Dockerfile or a copied file changes. To backfill an existing tag, run **Installer Artifacts** with that tag. Versioned releases (`cut-version.yml`) are never marked latest, so the latest release stays the newest Daily one whichever update channel an installation follows.

The builder runs on a `standard-4` container (4 vCPU, 12 GiB). `BUILDER_INSTANCE` on the maintenance Worker overrides it with `standard-1` to `standard-4`.

Created resources are retained. No automatic uninstall or database rollback is promised. The hosted installer Worker keeps application observability disabled to avoid persisting callback URLs. The installation service in the owner's account has Workers Logs on; it logs structured lines only (failed source reads by check, status and GitHub rate-limit headers), never tokens or response bodies. A hosted operator can change code; separate deployment is not trustlessness.

Maintenance-only variables are `OWNER_SESSION_TTL_SECONDS` (default 86400; accepted 60–2592000), `OWNER_RECOVERY_WINDOW_SECONDS` (default 900; maximum 86400), `OWNER_RECOVERY_MAX_ATTEMPTS` (default 10; maximum 100), and `OWNER_ROTATION_TTL_SECONDS` (default 900; maximum 3600). Real provisioned services require browser-generated recovery through `CLIENT_RECOVERY_REQUIRED=true`. These belong to the user-owned Worker, not the hosted installer. `BOOTSTRAP_OWNER_EMAIL` is an API Worker secret for experimental full installs: only that provider-verified identity can establish the first administrator. Election completion is recorded atomically and survives later owner account changes; ordinary authorization and suspension checks then apply. Preserve it across updates; `SETUP_TOKEN` separately authorizes initial provider configuration.

Deployment adds a hostname-specific `install.${BASE_DOMAIN}/*` Worker route alongside the custom domain, so SAM’s wildcard API route cannot intercept installer traffic. The staging workflow also provisions a temporary bootstrap Worker, checks anonymous rejection and authenticated ownership handoff, and deletes it in a finally block. This check uses the deployment token; it does not substitute for real OAuth consent verification.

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
