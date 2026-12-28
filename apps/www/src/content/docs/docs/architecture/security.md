---
title: Security Model
description: How SAM handles authentication, encryption, and credential management.
---

SAM's security model separates **platform secrets** (managed by operators) from **user credentials** (encrypted per-user in the database).

## Client address trust

The API reads client addresses only from `CF-Connecting-IP` (`clientIpFromHeaders`, `apps/api/src/lib/client-ip.ts`). Cloudflare overwrites this header at the edge. `X-Forwarded-For` and `X-Real-IP` are never fallback sources, because a caller can supply them. Another trusted ingress must overwrite `CF-Connecting-IP` from its TCP peer and prevent direct access to the origin; merely forwarding a caller's copy does not establish trust. There is no switch to trust arbitrary forwarding headers.

Missing or malformed addresses return no IP. API rate limiters then use one shared `unknown` bucket rather than allowing callers to rotate spoofed keys (`apps/api/src/middleware/rate-limit.ts`). BetterAuth uses the same trusted header for session addresses and its rate limiting, retaining the library's address normalization (`createAuth`, `apps/api/src/auth.ts`). Token, device, and workload sign-ins create sessions outside BetterAuth’s request context, so their routes pass inbound headers to `createSessionCookieForUser`, which stores only the shared helper’s validated address (`apps/api/src/services/session-factory.ts`). Setup-token verification uses the shared UTF-8 comparison helper, which folds length differences into the result and visits every byte without an early mismatch return (`constantTimeEqual`, `apps/api/src/lib/constant-time.ts`).

## Installer trust boundaries

The installer is a separate app (`apps/installer`) that you deploy into your own Cloudflare account (`apps/installer/scripts/deploy.mjs`). It has its own origin, Worker and session storage, and shares no analytics, SAM login sessions or SAM data bindings. No service operated by the SAM project is in the path. Its **Sign in with Cloudflare** uses a private OAuth client created in the same account, which Cloudflare lets only members of that account authorize. Anyone who can deploy Workers in the account can replace the installer's code, as with any Worker there.

An installation creates a user-owned maintenance service. Ownership passes through a one-use bootstrap claim, a browser-generated recovery credential saved before submission, and independent maintenance sessions (24 hours by default). For maintenance authentication, the user-owned coordinator stores recovery and session hashes rather than credential values. Recovery replacement is prepared, saved, then confirmed, preserving access if a response is lost.

Handoff removes the installer's OAuth and deployment-credential copies while retaining the bounded claim record until its original expiry for retry. Access expiry is enforced separately from cleanup; failed provider operations can delay deletion or revocation. No refresh token is requested or retained. Disconnect does not delete resources already transferred to the user.

A new installer installs SAM by default (`INSTALLER_MODE`, `apps/installer/scripts/deploy.mjs`); a full installation is still labelled experimental. Its design separates temporary bootstrap OAuth, user-owned maintenance deployment authority, storage access, and narrower normal SAM runtime authority (`createInstallationCredentials`, `apps/installer/src/credentials.ts`). Credential values pass through the installer's server-side session before transfer. Continued operation after OAuth revocation must be verified before claiming independence, and how Cloudflare treats those credentials once the installer's OAuth client is deleted is unverified, so removing an installer keeps its client unless asked otherwise (`apps/installer/scripts/remove.mjs`). Updates select an explicit immutable source version; they are not a promise of automatic conflict merging, transactional deployment, or database rollback. After a successful owner-approved job, the maintenance service replaces its own Worker code with the service bundle built from that job's source by the account-owned builder (`apps/installer/src/service/self-update.ts`). It takes no code, commit or storage key from a request, verifies the bundle against the builder's SHA-256 and the bundle's embedded content hash, and keeps its vars and secrets in place rather than re-sending them. The guarantee is that the service's code comes from the same approved source and the same build as the SAM it just deployed, not an independent attestation: the builder already runs that source and its locked dependencies with deployment authority, and a compromised build could already persist in SAM's own Workers. The self-update adds no authority beyond that, but it does make such a compromise persist in the service too.

An installation service can also take over a deployment it did not create (adoption, `scripts/deploy/installer-engine-adoption.ts`). The owner supplies that deployment's deploy-state passphrase in the installer; it is kept in the installer session's private storage until handoff, then only as a secret of the owner's maintenance Worker, never in the plan, which becomes a plain-text binding. Storage credentials are scoped to the adopted deployment's state and assets buckets (`adoptionCredentialBuckets`, `apps/installer/src/adoption-plan.ts`). Adoption looks for the state bucket under the adopted deployment's own names unless the owner names one (`previewAdoption`, same file), so a deployment whose state lives in another installation's bucket is not adoptable by default. The credential covers the whole state bucket: an owner who names a bucket shared with another deployment, or whose deployments share one bucket by convention (two environments of one prefix, `resolvePrimaryResourceNames` in `scripts/deploy/workflow-resource-names.mjs`), gives the service the other deployment's state too. The takeover refuses before changing the deployment when its database is newer than the source (`refuseRollback`; the check covers the database, not the ordering of application code), and before the state refresh and `pulumi up` when a refreshing preview would create, replace or delete a resource or update one in place, other than the Pages project properties SAM never sets: its deployment records, which every deploy rewrites, and its unused git build settings (`refusedTakeoverSteps`, `scripts/deploy/installer-engine-takeover-steps.ts`). The preview is checked again immediately before `pulumi up`; the two are separate commands, so this narrows the gap between check and apply without closing it. Adoption never sets `BOOTSTRAP_OWNER_EMAIL` or hands out a setup token. It never reads, replaces or creates the installation keys the API Worker holds: no deploy writes them (`scripts/deploy/installation-keys.ts`), and an adopted installation is never treated as new, so a missing key fails the job instead of being generated (`ensureInstallationKeys`). Old copies of those keys in the deploy state are removed from the state after the takeover's checks pass and the Worker is shown to hold every key by name (`retireKeyResources`). It also keeps the deployment's agent sign-in trust. Adoption jobs require a source whose installer protocol declares `adoption`, so an older engine cannot ignore the settings. A takeover needs two things an outsider does not have: Cloudflare authority over the deployment's account and zone (the installer checks both against the signed-in session and re-reads the zone, `SessionInstallation.preview` and `assertActiveZone`), and the passphrase. A passphrase that does not open the deploy state is refused at the first check (`refuseUnopenableState`) and could change nothing in any case, because Pulumi's preview, refresh and update all refuse it. The installer holds the passphrase until handoff, and with the owner's Cloudflare access it could decrypt the deploy state, which on a deployment from before the keys left Pulumi still holds copies of the installation keys until the takeover removes them, so a takeover should only be run from an installer the owner trusts or hosts. After a takeover the API Worker runs on the service's own Cloudflare token and R2 key (`scripts/deploy/configure-secrets.sh`); the credentials the previous deployment method used stay valid until the owner revokes them.

For installer-bound instances, `BOOTSTRAP_OWNER_EMAIL` restricts initial administration to the matching verified email (verified by an OAuth provider or by an emailed sign-in code). Other initial identities are denied; an atomic election handles concurrent callbacks and durably records completion. Later changes to the elected owner's email, role or status do not reopen that election or lock out other authorized users; normal suspension checks still apply. The separate `SETUP_TOKEN` authorizes first-run setup, not user login. Setup closes once it completes or once the instance has an active superadmin (`isSetupCompleted`, `apps/api/src/services/platform-config-core.ts`), and the deploy job masks the token in its log (`scripts/deploy/setup-token.ts`), because the log of a public repository is public. A GitLab login provider can refresh a linked account's profile only when its host is `https://gitlab.com` or comes from the `GITLAB_HOST` Worker variable (`selectGitLabOAuthConfig`, `apps/api/src/services/platform-config-oauth.ts`): a self-managed host saved at runtime reports whatever its operator wants, so its email claims are treated as unverified and its accounts are stored under host-scoped ids (`gitLabLoginProvider`, `apps/api/src/services/gitlab-login-provider.ts`), because GitLab user ids are public and an account is otherwise matched on provider and id alone. Repository access then uses only a GitLab login the configured host issued (`gitlabAccountScope`, `getBetterAuthAccessTokenForProvider`), so one host's token is never refreshed against or sent to another; better-auth's HTTP token endpoints (`/api/auth/get-access-token`, `/refresh-token`, `/account-info`) are closed for the same reason (`routes/auth.ts`). A host saved at runtime that equals the `GITLAB_HOST` pin is trusted like the pin. GitHub and Google have fixed identity hosts for sign-in. Existing accounts can explicitly connect GitHub/GitLab only after a one-time mailbox sign-in check bound to the live session and provider, rechecked at callback; implicit linking and Google linking are refused. The installer's setup link carries it in the URL fragment, which browsers never send to a server; the setup page removes it from the address bar on load. Ordinary installations without this optional binding elect their first superadmin once, with one atomic update that promotes the signing-in user only while they are the only real account, and record it durably so the election never reopens (`establishFirstSuperadmin`, `apps/api/src/services/first-superadmin.ts`).

## Cloud Credential Model (BYOC + Platform Fallback)

SAM supports **Bring-Your-Own-Cloud (BYOC)**: users and self-hosters may store their own Hetzner, Scaleway, Vultr, Infomaniak, DigitalOcean, UpCloud, or GCP credentials, encrypted per-user in D1. This is the model for self-hosted deployments and BYO-key users.

An installation administrator can also enable a **platform-level cloud credential** (`platform_credentials`, `credential_type=cloud-provider`). VM provider resolution uses **project credential → user credential → platform credential** (`resolveCredentialSource()` in `apps/api/src/services/provider-credentials.ts`), so where the project or platform can supply one, a user does **not** need their own cloud credential for SAM to provision workspaces or deployment nodes. Installations without a project or platform credential rely on user-supplied BYOC tokens.

## Credential Types

### Platform Secrets

These Cloudflare Worker secrets are generated or copied during deployment and are required for a fully functional install:

| Secret                       | Purpose                                                                                                                                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ENCRYPTION_KEY`             | AES-256-GCM master key for BetterAuth sessions and user credential encryption                                                                                                                                                                    |
| `BETTER_AUTH_SECRET`         | Optional override for BetterAuth session cookies (falls back to `ENCRYPTION_KEY`)                                                                                                                                                                |
| `CREDENTIAL_ENCRYPTION_KEY`  | Optional override for user credential encryption (falls back to `ENCRYPTION_KEY`)                                                                                                                                                                |
| `JWT_PRIVATE_KEY`            | RSA-2048 key for signing workspace and callback tokens                                                                                                                                                                                           |
| `JWT_PUBLIC_KEY`             | RSA-2048 key for token verification (exposed via JWKS)                                                                                                                                                                                           |
| `DEPLOY_SIGNING_PRIVATE_KEY` | Ed25519 key for signing deployment apply payloads (installation key)                                                                                                                                                                             |
| `DEPLOY_SIGNING_PUBLIC_KEY`  | Ed25519 key for deployment-node payload verification (installation key)                                                                                                                                                                          |
| `CF_API_TOKEN`               | Cloudflare deploy, DNS, Origin CA certificate issuance, observability, and AI Gateway operations (requires Account → Cloudflare One Connector: cloudflared → Edit for VM tunnels, and Account → SSL and Certificates → Edit for public-IP nodes) |
| `CF_ACCOUNT_ID`              | Cloudflare account identifier used by account-scoped Cloudflare APIs                                                                                                                                                                             |
| `CF_ZONE_ID`                 | Cloudflare zone identifier used for DNS and Origin CA operations                                                                                                                                                                                 |

Installation keys (encryption, JWT, deploy-signing, preview-signing and VAPID keys) are created once, straight into the API Worker's secrets, when an installation is first set up (`scripts/deploy/installation-keys.ts`). No copy exists in Pulumi state, GitHub or anywhere a person can read it, and deploys only check the keys' names. Cloudflare secrets remain Worker secrets because they are deployment trust roots. GitHub App/OAuth, GitHub webhook, Google OAuth, GitLab OAuth, analytics forwarding, R2 attachment-upload credentials, and smoke-test auth flags can be supplied as optional Worker secret fallbacks when an installation needs them. Runtime platform values saved through first-run setup or the superadmin platform config UI are stored encrypted in D1 and override environment fallbacks. They never appear in source control. Neither the first-run setup endpoints (`/api/setup/*`) nor the superadmin platform config endpoint (`/api/admin/platform-config`) ever return a secret value: their responses carry only per-field configured/source status, projected by `getPlatformConfigStatus` (`apps/api/src/services/platform-config-status.ts`).

Production deployment secrets are additionally bounded by a GitHub Environment policy that permits deployments from the selected `main` branch only. This external policy is required because a workflow file on another branch cannot be trusted to enforce its own branch check. Deploy Production never runs on its own: it is dispatched by hand, and it re-resolves the current `main` tip and deploys only that tip, which must have its own successful `main` push CI run unless an audited emergency override reason is given (`validateProductionDispatch()` in `scripts/deploy/validate-production-dispatch.ts`). Routine production updates go through the installation's own installation service instead.

New VM nodes do not require static `ORIGIN_CA_CERT` or `ORIGIN_CA_KEY` Worker secrets. If those legacy secrets exist from an older deployment, remove them after draining old nodes and confirming the per-node CSR model is deployed.

### Platform Integration Credentials

Admin-managed integration secrets stored encrypted in D1:

| Credential                       | Purpose                                                    | Resolution order                                               |
| -------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------- |
| GitHub OAuth client secret       | GitHub sign-in and OAuth refresh                           | Runtime D1 → Worker env → unset                                |
| GitHub App private key           | Installation tokens for repository access                  | Runtime D1 → Worker env → unset                                |
| GitHub webhook secret            | GitHub App webhook HMAC verification                       | Runtime D1 → Worker env → unset                                |
| Google login OAuth client secret | Google sign-in (BetterAuth social login)                   | Runtime D1 → Worker env (`GOOGLE_LOGIN_CLIENT_SECRET`) → unset |
| GitLab OAuth client secret       | GitLab sign-in and repository access                       | Runtime D1 → Worker env (`GITLAB_CLIENT_SECRET`) → unset       |
| Google infra OAuth client secret | Keyless GCP/WIF authorization (separate client from login) | Runtime D1 → Worker env (`GOOGLE_CLIENT_SECRET`) → unset       |

#### Propagation delay after a change

Resolving the table above costs 13 D1 queries and runs on the authentication preamble of every
authenticated request, so the result is cached in memory per Worker isolate for
`PLATFORM_CONFIG_CACHE_MS` (default 60 seconds — see the
[configuration reference](/docs/reference/configuration/)).

The isolate that performs a change drops its own cache immediately, so an admin always sees their
own write. **Other warm isolates continue serving the previous values for up to the configured
TTL.** When rotating a credential in response to a suspected compromise, treat the old value as
still live for that window; revoke it at the provider (GitHub, Google, GitLab) rather than relying
on the SAM-side change alone. Setting `PLATFORM_CONFIG_CACHE_MS=0` disables the cache entirely at
the cost of 13 extra D1 queries per authenticated request.

### User Credentials

User-provided secrets stored encrypted in D1:

| Credential                      | Purpose                                                                                                        | Encryption                     |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Cloud provider credentials      | VM provisioning (Hetzner, Scaleway, Vultr, Infomaniak, DigitalOcean, UpCloud, GCP WIF or service-account JSON) | AES-256-GCM, per-credential IV |
| Agent API keys                  | Claude, OpenAI, Gemini, and other agent access                                                                 | AES-256-GCM, per-credential IV |
| Agent OAuth tokens              | Claude Pro/Max, Codex subscriptions                                                                            | AES-256-GCM, per-credential IV |
| Composable credentials (`cc_*`) | Reusable credential + configuration attachments layered per project/profile                                    | AES-256-GCM, per-credential IV |

Cloud provider credentials are stored with a `credentialType` of `cloud-provider`. GCP can use recommended keyless WIF or an OAuth-free service-account JSON key for VM provisioning. User credentials are **never** stored as environment variables or Worker secrets.

## Authentication Flow

SAM uses **BetterAuth** with configured OAuth login providers, and email codes where email is available, for user authentication:

1. User clicks a configured sign-in provider such as GitHub, Google, or GitLab
2. API redirects to that provider's OAuth flow
3. The provider returns an authorization code
4. API exchanges code for access token
5. API fetches user profile and email
6. BetterAuth creates/updates user record and session
7. Session cookie set in browser

Where the deploy prepared Email Sending, BetterAuth's email OTP plugin also signs people in with a six-digit code (`services/email-sign-in.ts`):

1. User enters an email address; the API emails a code from `sign-in@agents.<BASE_DOMAIN>` only if the address belongs to an account, or it is the installer owner email before that owner exists. The response is identical either way, and the code is sent after the response (`waitUntil`), so timing reveals nothing. Deployments without an owner email never create accounts by email.
2. User enters the code. It is stored hashed, expires after 5 minutes and allows 3 attempts.
3. BetterAuth marks the email verified and creates the session, running the same user and session hooks as OAuth sign-in.

Code requests and code redemptions are limited per IP address. Requests and redemption guesses are also limited per recipient, across all IP addresses (`agentEmail.signInCodesPerIpPerHour`, `agentEmail.signInCodesPerEmailPerHour`, `agentEmail.signInCodeAttemptsPerEmailPerHour`). Each code also allows only 3 guesses. The plugin's password-reset, verification and email-change routes return 404.

### Two-factor authentication

A user may add an authenticator app (TOTP) and passkeys (WebAuthn) as second factors, with single-use recovery codes ([user guide](/docs/guides/two-factor-authentication/)). BetterAuth's own two-factor plugin is not used: it challenges only password sign-ins, and SAM has none. The implementation is `apps/api/src/services/two-factor/`.

- **State on the session.** `users.two_factor_enabled` and `sessions.two_factor_verified_at` / `two_factor_method` (migration 0273) are BetterAuth additional fields with `input: false` (`better-auth-fields.ts`), so they come back with every session read at no extra query. A session of a user with two-factor on and no proof is **pending** (`isSecondFactorPending`, `session-state.ts`).
- **Every session reader refuses a pending session** with 403 `SECOND_FACTOR_REQUIRED`: `requireAuth` (only the challenge routes pass `allowPendingSecondFactor`) and `optionalAuth` in `middleware/auth.ts`; `/api/auth/me` and the BetterAuth catch-all (`restrictedSessionRefusal`, `routes/auth.ts`, which admits only get-session, sign-out and starting a fresh sign-in); device-flow approval (`getAuthenticatedUser`, `services/session-factory.ts`); the workspace subdomain proxy; and the account-link request.
- **Verification** (`routes/two-factor-challenge.ts`) records the method and time on the session row, scoped by session and user id (`markSessionSecondFactorVerified`, `factors.ts`). Authenticator codes are 6 digits, 30-second steps, one step of drift, and a code for an already-used step is refused by a compare-and-set on `user_totp_factors.last_used_step`, bound to the secret the code was checked against so a code from an authenticator replaced mid-request matches nothing (`verifyTotpCode`). Recovery codes are stored as HMAC-SHA256 under the token-hash key (`getTokenHashKey`); spending one and marking the session are one transaction, and the mark applies only when this request's own UPDATE spent the code (`redeemRecoveryCode`), so a failed request leaves the code usable. WebAuthn ceremonies use `@simplewebauthn/server` (loaded on first use) with relying party `app.<BASE_DOMAIN>` and origin `https://app.<BASE_DOMAIN>` (`config.ts`), so workspace pages on other subdomains cannot request these passkeys; user verification is preferred, not required, since the passkey is itself the second factor; challenges live in D1 `verifications`, bound to the session id and deleted by the read that consumes them (`passkeys.ts`). An assertion is verified only against the signed-in user's own credentials, and counts only if one compare-and-set on that passkey row succeeds: the row still exists (a passkey removed mid-assertion verifies nothing) and its signature counter moves forward, or stays 0 for authenticators that never count (`verifyPasskeyAssertion`).
- **Guessing** is bounded per account across all its sessions: each code attempt (authenticator, recovery code, setup confirmation) reserves budget in one atomic upsert before the code is checked, so parallel requests cannot exceed it (`reserveAttempt`, `attempts.ts`); `security.twoFactorMaxFailedAttempts` attempts without a success lock code verification for `security.twoFactorLockoutSeconds`. Passkey assertions cannot be guessed and neither spend nor are blocked by this budget. Requests are also limited per IP (KV rate limit).
- **Atomic changes.** Adding a factor (including storing a new passkey, `prepareRegisteredPasskey`), confirming an authenticator, removing a factor and the superadmin reset are single D1 batches (`completeFactorEnrollment`, `removeTotp`, `removePasskey`, `resetTwoFactor`). The session mark follows the factor write directly and applies only when this request's write landed (`changes() = 1`); recovery codes are conditional on the new factor existing. Every factor write and recovery-code regeneration also requires the asking session to still exist (`ACTING_SESSION_LIVE`, `factors.ts`): a reset deletes every session of the account, so a change already in flight when the reset commits writes nothing. Regenerating codes additionally requires two-factor to still be on (`issueRecoveryCodes`). When two-factor turns off, sessions still waiting for a second factor are deleted, never promoted.
- **Origin and caching.** Every write route requires the app origin (`requireTrustedWriteOrigin`), because body-less POSTs are CORS-simple and same-site workspace pages receive the session cookie. Responses carrying a TOTP secret or recovery codes are `Cache-Control: no-store`.
- **Alerts.** Factor changes, recovery-code regeneration and resets email the account owner (`two-factor-changed`, `services/security-alerts.ts`). Delivery is best effort: it is attempted once after the change commits, a failure is logged and not retried, and the change is never rolled back because mail failed.
- **Credential sessions.** Sessions created by token-login, the CLI device flow and agent sign-in are marked `credential` (`credentialSessionFields`, called from `createSessionCookieForUser`): the personal access token or approval behind them was created by a session that already passed the second factor, or by the operator's agent sign-in trust. They pass the sign-in gate and never satisfy step-up. Enabling two-factor does not revoke existing personal access tokens. Sessions created before migration 0273 carry no marker, so once their user turns two-factor on they are pending like any other session; the CLI or token holder signs in again. They are deliberately not exempted, since an exemption cannot tell an old CLI session from an old browser session.
- **Step-up.** `requireRecentSecondFactor()` (`middleware/two-factor.ts`) refuses with 403 `SECOND_FACTOR_STEP_UP_REQUIRED` unless the user has no second factor or the session proved a real factor within `security.twoFactorStepUpMaxAgeSeconds`. It guards every change to second factors (`routes/two-factor-settings.ts`) and the superadmin reset (`routes/admin-two-factor.ts`); the web app retries after a prompt (`useStepUp`).
- **Storage.** Authenticator secrets are AES-GCM encrypted with the credential key and listed for self-hosted key rotation (`selfhost/key-rotation/d1-locations.ts`). Every two-factor table cascades from `users`.

### Session cookie write origin

Workspace port pages (`ws-<id>--<port>.<BASE_DOMAIN>`) are same-site with the API, so a browser sends them the session cookie. Credentialed CORS only stops requests that need a preflight, such as a PUT, or a POST sent with `Content-Type: application/json`. A JSON body sent as `text/plain` needs no preflight. Multipart uploads are CORS-simple requests and skip the preflight. Every cookie-authenticated multipart POST therefore checks the request's origin first: library upload (`routes/library.ts`), chat-session workspace file upload (`routes/projects/files.ts`) and transcription (`routes/transcribe.ts`). Library file replacement is a PUT, so CORS covers it. A request that carries `Origin` or `Sec-Fetch-Site` must come from exactly `https://app.<BASE_DOMAIN>` (or, only when `BASE_DOMAIN` is itself local for `pnpm dev`, exactly the Vite app origin `http://localhost:5173` or `http://127.0.0.1:5173`; other loopback ports are refused, because a different local app on the same host is same-site) and must not say `cross-site`. A request with neither header, such as the CLI, passes; browsers send `Origin` on every POST. See `requireTrustedWriteOrigin` in `apps/api/src/lib/browser-write-origin.ts`. Answering an agent interaction and supplying a requested secret always require that same app origin (`requireExactBrowserOrigin`) and refuse a request with no `Origin`.

POST routes that read a JSON body without rejecting a non-JSON content type do not yet have this protection. That includes raw `c.req.json()`, `parseOptionalBody`, and `jsonValidator` when its schema accepts `{}`, because Hono hands the schema `{}` for a non-JSON content type. Tracked in `tasks/backlog/2026-11-18-text-plain-json-csrf-on-raw-json-routes.md`.

### Token Types

| Token           | Lifetime             | Purpose                          | Validated By            |
| --------------- | -------------------- | -------------------------------- | ----------------------- |
| Session cookie  | 7 days               | Browser authentication           | API Worker (BetterAuth) |
| Workspace JWT   | 1 hour               | Workspace connection auth        | VM Agent (via JWKS)     |
| Bootstrap token | 15 minutes (default) | One-time VM credential injection | API Worker              |
| Callback token  | 24 hours (renewable) | VM Agent → API callbacks         | API Worker              |

### SAM Connector tokens

The [SAM Connector](/docs/guides/sam-connector/) lets an external AI app act as a person through
OAuth, with each installation as its own authorization server (dynamic client registration). The
person approves the requested scopes on SAM's consent page, which names the app and the host it
returns to and warns when that host is a local program.

- Tokens are stored hashed, and their authorization properties are encrypted.
- Refresh tokens rotate on every refresh. Reusing a spent refresh token revokes the whole
  connection, including its access tokens, and the app has to reconnect.
- A revoked connection is rejected at once by an authorization check in D1. Revoking it from
  Settings or Admin also deletes its tokens from KV.
- Every operation runs as the person, with their current project membership, and only on chats they
  started when it replies to, answers, or stops work. Personal API tokens used as Connector bearers
  carry both scopes, still subject to the installation's Connector and write switches and limits.

### Callback Tokens

VM agents call the API Worker with RS256 callback tokens signed by the Worker (`apps/api/src/services/jwt.ts`, verified in `jwt-verify.ts`). There are two scopes, and neither can stand in for the other. `verifyCallbackToken` rejects a token with no `scope` claim or no `iat` claim. SAM has not minted unscoped tokens since March 2026, and every signer sets `iat`. Only a self-hosted installation that raised `CALLBACK_TOKEN_EXPIRY_MS` to many months could still hold an unscoped token, on a node running since before then. Such a node must be recreated:

- **Node tokens** (`scope: node`) authenticate node-level callbacks such as heartbeats and error reports. They are renewed in the heartbeat response while the node is not terminal (`apps/api/src/routes/node-lifecycle.ts`).
- **Workspace tokens** (`scope: workspace`) authenticate everything about one workspace: chat messages, session snapshots, git credentials, runtime assets, task status and ACP activity. The Worker hands one to the node when it creates or restores the workspace.

Both last `CALLBACK_TOKEN_EXPIRY_MS` (24 hours by default). A workspace token is renewed without ever leaving its workspace's scope:

1. **Renewal.** After each successful heartbeat, the VM agent renews workspace tokens that are past `CALLBACK_TOKEN_REFRESH_THRESHOLD_RATIO` of their lifetime by calling `POST /api/workspaces/:id/callback-token/renew` with two proofs: the workspace's current, unexpired token and the node's own token. The Worker renews only when D1 binds the workspace to that VM node, the node belongs to the workspace's owner, and both are still active (`apps/api/src/services/workspace-callback-token-renewal.ts`). A node token alone cannot obtain a workspace token, a workspace token copied out of a devcontainer cannot renew itself, and an expired token is never renewed. Authenticated renewal attempts are limited per workspace (`RATE_LIMIT_CALLBACK_TOKEN_RENEWAL`, counted atomically in D1), so a holder of both proofs cannot mint tokens in a loop.
2. **Delivery.** When the Worker asks a VM node to snapshot a session for sleep, the request carries a fresh workspace token over the authenticated node-management channel, the same way workspace creation does. It is minted only if the workspace is still active on that node.

Neither path serves Instant (cf-container) workspaces. Their container receives a fresh token on every cold wake, one per container generation, and the previous generation's tokens are retired (see Credential generations below).

Deleting, stopping or sleeping a workspace ends its callback authority at once. SAM has no per-token revocation list. Instead, each use re-reads the workspace and its node in D1, and only an active workspace (`creating`, `running` or `recovery`) on a node that is not ending (`stopping`, `stopped`, `destroying`, `deleting`, `destroyed` or `deleted`; `nodeStatusTerminatesCallbacks`) is accepted (`assertWorkspaceAcceptsCallback` in `apps/api/src/routes/workspaces/_helpers.ts`). Endpoints that return secrets or rotate credentials re-read the full workspace incarnation again just before they respond (`assertWorkspaceCallbackIdentityCurrent`). The same check gates the SAM AI proxy (`verifyAIProxyAuth` in `apps/api/src/services/ai-proxy-auth.ts`), so a stopped workspace's token cannot keep spending model credentials. A workspace never moves to another node: placement only sets `node_id` while it is empty, and deleting the node clears it. A renewed token keeps its first issue time in a `gen_iat` claim, so the Instant stale-callback guard compares generations correctly (`apps/api/src/routes/_stale-callback-guard.ts`).

The workspace's SAM MCP token follows the same rule, and also follows the authority of the user it acts for (`validateActiveWorkspaceMcpToken` in `apps/api/src/services/mcp-token-lifecycle.ts`). MCP tool calls, webhook-claim redemption and the GCP deployment identity endpoint accept it only while, in a single D1 read:

- its workspace is active on a live node, runs the token's credential generation, and still belongs to the token's user and project;
- that user's account still exists and is not suspended;
- that user has an `active` membership in the project, the same condition the REST API checks (`requireActiveProjectMembership` in `apps/api/src/middleware/project-auth.ts`). Project owners hold an active `owner` membership.

Some failures delete the token, because no later state can make it valid again: a deleted, missing or reassigned workspace, a deleted user account, a membership marked `removed` (offboarding), or no membership row at all. Other failures only refuse the call and keep the token, because the state can be reversed: a suspended account, a `pending` account while signup approval is required, a membership that is `invited` or `suspended`, or a workspace that is stopped, sleeping or on an ending node. A token issued to a runtime the workspace has since replaced is also refused and kept, not because that can be reversed, but because its own VM agent still has to exchange it (see [Credential generations](#credential-generations)). Every deleting check runs before every refusing one, so a reversible state cannot hide a permanent one. If a suspended member is also removed, the token is deleted, and reinstating them later does not revive it. An agent whose user is unsuspended or approved can use its token again straight away, with no restart. A `pending` account is gated the same way REST gates it (`isBlockedBySignupApproval` in `apps/api/src/services/signup-approval.ts`). It is refused while signup approval is required, unless its platform role is admin or superadmin, and accepted otherwise. The current `signup.requireApproval` setting is read in the same D1 query and never cached, so turning approval on stops a pending owner's already-running agent on its next call.

The token check does not look at the member's role. Tools that need a particular capability check the current role themselves. Destructive orchestration tools require `task:write` (`apps/api/src/routes/mcp/orchestration-authority.ts`). The GCP deployment identity endpoint requires `deployment:deploy` before it reads its cached identity token or signs a new one (`apps/api/src/routes/project-deployment.ts`).

Browser WebSockets on a project (`GET /api/projects/:projectId/sessions/ws`) check membership only when they open, so they are closed when access ends. The upgrade route (`routes/chat.ts`) passes the user it authenticated to `forwardWebSocket` (`packages/project-data/src/client/project-data.ts`), which sets it on the forwarded request in place of any browser value, and the Durable Object refuses a socket without it (`admitBrowserSocket` in `packages/project-data/src/do/session-sockets.ts`). Offboarding a member (`routes/projects/member-offboarding.ts`) and suspending an account (`routes/admin.ts`) close that user's sockets with close code 4403 (`services/project-socket-revocation.ts`, `closeBrowserSocketsForActor`), and the upgrade route refuses a new one. Right after accepting a socket, the Durable Object re-reads the user's membership and account status from D1 (`closeIfAccessRevoked`). Until that check succeeds, a hibernation attachment withholds all project and transcript broadcasts while keeping the socket visible to revocation. Confirmed loss of access closes with4403; an unavailable lookup or missing project identity closes with retryable1013. A revocation close during the lookup cannot be undone by a late positive result. Existing sockets from earlier releases retain their broadcast behavior and remain subject to actor revocation. A failed close is logged; suspension then answers 503 so the admin can suspend again, and that retry closes sockets on every project the user is an active member of plus every project they were removed from since the suspension began, so a membership removed between attempts is still reached (`closeSuspendedUserSockets`; the admin route records the suspension start in `users.suspended_at` on the transition into suspension, keeps it on every retry, and clears it on approval; an account suspended before that column existed has no recorded start, so its retries cover every removed membership). Two gaps remain, tracked in `tasks/backlog/2026-11-18-project-socket-access-reconcile.md`: a close that fails during offboarding has no automatic retry, and sockets outlive sign-out. Browser sockets are read-only: `webSocketMessage` in `packages/project-data/src/do/index.ts` refuses a `message.send` frame.

Removing a member does not stop the workspaces they started. Those workspaces lose MCP access as described above, but they keep running until they are stopped. Their callback tokens are checked against the workspace, not the member.

While a workspace is ending, a few cleanup calls are still accepted:

- node heartbeats and error reports, while the node itself is not ending (`nodeStatusTerminatesCallbacks` in `apps/api/src/services/node-callback-auth.ts`)
- a provisioning-failure report for a workspace already in `error`
- idempotent replays of an eviction report
- resource-telemetry flushes, bound to the workspace's project and node (`apps/api/src/routes/projects/workspace-resource-history-callback.ts`)

A rejected call against a workspace that is being deleted is recorded as evidence that its runtime is still alive. An ending workspace cannot fetch credentials, use the AI proxy or MCP, renew its token, upload session snapshots, or change task or chat state.

#### Credential generations

The same workspace ID can run again under a new runtime: a VM workspace is restarted or rebuilt, or an Instant container wakes from sleep or recovers from a crash. The previous runtime's credentials stop working at that moment, even though they are unexpired and the workspace is active again. Each workspace and each node row has a credential generation (`callback_generation`), and every credential minted for a runtime carries it: callback JWTs as the `cgen` claim, SAM MCP tokens in their stored data.

- **Rotation.** The write that reactivates the runtime also rotates the generation: `reserveWorkspaceRestart` and the rebuild update for VM workspaces (`apps/api/src/services/workspace-placement.ts`, `apps/api/src/routes/workspaces/lifecycle.ts`), and `persistRuntimeRecovering` for Instant containers, which rotates the workspace and its node together (`apps/api/src/durable-objects/vm-agent-container-recovery.ts`). An Instant conversation's sleep rotates both rows again, in the same D1 batch that commits the sleep, so the slept container's credentials stop working while the conversation is asleep (`apps/api/src/services/instant-sleep-credential-retirement.ts`). A sleep that is retried or cancelled before it commits rotates nothing, so the still-running container keeps working.
- **Checking.** `verifyCallbackToken` compares the token's `cgen` with the row it names, so every callback sink, the AI proxy and token renewal inherit the check (`apps/api/src/services/callback-token-generation.ts`). A retired generation gets `401`. `validateActiveWorkspaceMcpToken` compares the MCP token's generation in the same row read and refuses a retired token without deleting it, because its own VM agent may call a tool after the restart and before it exchanges the token. The rule-49 identity fences include the generation, so a request authenticated just before a replacement cannot act on the new runtime.
- **Delivery.** The new runtime receives its credentials from the same flow that starts it. An Instant wake mints the node token, workspace token and MCP token for the new generation. A VM restart or rebuild sends the new workspace token in the restart request over the node-management channel. The VM agent installs it, exchanges each agent session's SAM MCP token through `POST /api/workspaces/:id/mcp-token/rotate`, which needs both the new workspace token and the old MCP token (`apps/api/src/services/mcp-token-rotation.ts`), and then restarts each agent process that started with the old credentials, keeping its session so the conversation resumes. The exchange can be repeated: it overwrites the old token's record with a marker naming the replacement (`markMcpTokenSuperseded` in `apps/api/src/services/mcp-token.ts`), kept for `operations.mcpTokenExchangeReplayWindowSeconds` (10 minutes by default). A repeat with the same two proofs returns the same replacement (a KV location that has not yet seen the marker mints a second, equally valid one that overwrites it); the marker authorizes no tool call and gives another workspace nothing. A location that sees the marker before the replacement answers 503, which the VM agent retries. A repeat re-reads the workspace before answering, like a first exchange, so a workspace deleted or restarted meanwhile gets no token. A token that is unknown, over its lifetime, malformed or superseded is logged as `mcp_token.refused` with that reason and a hash prefix of the token, never the token itself. A stored token refused by the workspace or user checks is logged as `mcp_token.workspace_rejected`, and a refused exchange as `mcp_token.rotation_refused` or `mcp_token.rotation_rejected`. Renewal and heartbeat refresh keep the generation the presented token proved, never a newer one.

**Renewal before the hard lifetime.** A SAM MCP token stops `MCP_TOKEN_MAX_LIFETIME_SECONDS` (24 hours by default) after it was created, however much it is used. So that an agent session awake longer than that keeps its SAM tools, the VM agent asks after each successful heartbeat whether each session's token is due (`renewDueSamMcpTokens` in `packages/vm-agent/internal/server/workspace_mcp_token_renewal.go`), through `POST /api/workspaces/:id/mcp-token/renew` (`renewWorkspaceMcpToken` in `apps/api/src/services/mcp-token-renewal.ts`). The request needs three proofs: the workspace's current callback token, the hosting node's own token and the MCP token itself. The coding agent holds only the last, so it cannot renew its own access, and an expired or retired MCP token is never renewed. The Worker checks the node binding and the workspace's state and generation as for callback-token renewal, then that the MCP token is active and belongs to that workspace, user, project and generation, and that its user and project membership still authorize it, by the same verdict every tool call applies (`readMcpTokenWorkspaceAuthority` in `apps/api/src/services/mcp-token-lifecycle.ts`). A permanent failure, such as a removed user or membership, refuses the token for good. A reversible one, such as a suspended user or membership or an account awaiting approval, only holds renewal: the answer is "not renewed, ask again later", nothing is issued or counted, the agent keeps its token, and it renews once access is restored, provided the token has not idled out meanwhile (`MCP_TOKEN_TTL_SECONDS`; logged as `mcp_token.renewal_deferred`). Only then does an attempt count against `operations.mcpTokenRenewalLimitPerHour` per workspace (counted atomically in D1, `workspace_mcp_token_renewal_rate_limits`).

A token is due within `operations.mcpTokenRenewalLeadSeconds` (6 hours by default) of its hard lifetime, but never before it is `operations.mcpTokenRenewalMinAgeSeconds` old (5 minutes by default), so a lead set close to the lifetime cannot make a session renew and restart every minute. The Worker then mints a successor with the same context, a fresh lifetime and the generation it verified, and names it under a separate key (`recordMcpTokenRenewal`) so a repeated request gets the same successor. The old token's record is not rewritten: it keeps working until its own lifetime, and a failed renewal leaves it in place. The successor lives its whole lifetime until it is first used, because the session only switches to it when idle; from then on it slides the normal idle TTL. Exchanges and renewals both index each successor under the first token of its chain, each entry lasting as long as its token can (`recordMcpTokenSuccessor`), so revoking any token of the chain, as cleanup does when a task fails to start, removes every token that replaced or renewed it, however many times (`revokeMcpToken`). The index is read with a KV list, which is eventually consistent, so a successor written within about the last minute can be missed. Revocation therefore marks the chain revoked before it lists it, and a renewal or exchange checks that mark after recording its successor and withdraws the successor if it is set; every token is also still checked against its workspace on each use.

The VM agent installs the successor like an exchanged token. An agent that reaches SAM tools through the local address below needs nothing more: its next call carries the successor. An agent started with the direct configuration is restarted onto it only while the session is idle: no turn in flight, no open tool call, and no harness background work or agent output within `MCP_TOKEN_RENEWAL_SETTLING_WINDOW` (5 minutes by default; agent output is timed by the first restart check that sees it, so the restart can wait a full window after the renewal even when the agent was already quiet), so a turn the agent starts on its own is not interrupted (`RestartIdleAgentProcessForCredentialRenewal` in `packages/vm-agent/internal/acp/session_host_idle_credential_restart.go`). A prompt that arrives while the process is being replaced is refused, as during any other agent restart. A session whose agent cannot reload its conversation after a restart, or that reads its agent credential from a file written when it started, is never restarted for renewal. If the agent is still running when the previous token's lifetime passes, the VM agent records it once as a warning in the node's error log (agent source label `sam-mcp-token-renewal`), with reason `renewed_never_idle` (the session never went idle) or `renewed_restart_unsupported` (it cannot be restarted). The change is in the VM agent, so it reaches only nodes created after the release that carries it.

**SAM tools through a local address (rented VMs).** On a rented VM the coding agent does not receive the SAM MCP token. Before each agent process starts in a devcontainer, the VM agent opens a listener on `127.0.0.1` inside that container's network namespace (`listenInNamespace` in `packages/vm-agent/internal/samtools/netns_linux.go`; `prepareSamToolsProxy` in `packages/vm-agent/internal/acp/session_host_sam_tools.go`). It enters the namespace only if its identity still matches the container's, so a container that ended meanwhile cannot leave the listener elsewhere. The agent is configured with `http://127.0.0.1:<port>/mcp` and no credential: no `Authorization` header in the ACP session request, no `bearer_token_env_var` in Codex's `config.toml` and no `SAM_MCP_TOKEN` in its environment (`agentMcpServers`). The same address is in `SAM_MCP_URL` for shell commands, such as redeeming a webhook claim (`withSamToolsURLEnv`). The listener runs in the VM agent, which adds the chat's current token to each request and forwards it to `https://api.${BASE_DOMAIN}/mcp` (`packages/vm-agent/internal/samtools/proxy.go`). It forwards only `/mcp` and the paths below it, refuses requests carrying an `Origin` header or a `Host` other than its own address, and drops cookies the caller sends. The token stays where it already was: in the VM agent's memory and its state database on the host (`PERSISTENCE_DB_PATH`), outside every devcontainer; no new copy is made. The socket belongs to the container's namespace, so nothing outside the container can connect to it, and the workspace port and local-forward relays refuse its port by identity (`refuseSamToolsProxyPort` in `packages/vm-agent/internal/server/sam_tools.go`), so a port link cannot reach it either. Inside the container any process can reach it, including another chat's agent in the same workspace: the listener stands for its chat, as the token did. A devcontainer that shares the VM's own network gets no listener, since one there would be reachable from the host. The listener is kept across agent restarts in the same container, replaced when the container's namespace changes, and closed when the chat stops or is suspended, or when an agent start is not proxied. A renewed token is used from the next request, so a proxied agent is not restarted for renewal and the previous token's lifetime is not a hard stop for it. The agent no longer holds a SAM tools token it can print or be talked into sending; a privileged container can still escape deliberately.

When code inside the container could have caused the failure, the agent starts without SAM tools rather than with the token: the listener could not be opened (`listener_failed`), the container's namespace could not be found (`container_namespace_unresolved`), or the container changed while the listener was opened (`container_changed_during_open`, after one retry if the container restarted in the meantime). Conditions only the node operator or the repository's devcontainer configuration can cause still start the agent with the direct configuration, as before: the container shares the VM's network (`container_shares_host_network`), the chat's SAM endpoint is not an https URL (`endpoint_not_https`), or the VM agent could not read its own namespace (`proxy_not_configured`). Each outcome is recorded as a warning with that single reason in the node's error log (`outcome` is `withheld` or `direct`); a direct agent is renewed by restart as above. Making those fail closed too is tracked in `tasks/backlog/2026-12-28-sam-tools-proxy-fail-closed.md`. Setting `SAM_TOOLS_PROXY_ENABLED=false` in the VM agent's environment on a node turns the proxy off for that node's next agent starts; the change is in the VM agent, so only nodes created after the release that carries it have the proxy. Instant, own machines and own Macs still hand the agent its token; each gets the same design in its own change (idea `01MAXAHEFM7GTP8V7VBYKQZ26A`).

Instant workspaces, own Macs, and own machines whose stored facts do not say Linux are refused with 403 `MCP_TOKEN_RENEWAL_UNAVAILABLE`, decided from the stored node runtime and class and, for an own machine, the operating system it reported when it enrolled (`renewalUnavailableReason` in `apps/api/src/services/mcp-token-renewal-runtime-gate.ts`). The refusal is not counted against the limit. Inside an Instant container the standalone agent and the coding agent share one container, so a renew route usable from there would let the container extend its own SAM tool access indefinitely; an Instant container gets fresh tokens on every wake, and the hard lifetime is the bound. An own Linux machine renews. Each of its workspaces runs in its own container, whose first process is the agent binary's own init: it keeps the workspace's environment, and the machine credential in it, unreadable to the chat's processes (`RunSlotInit` in `packages/vm-agent/internal/machine/slot_init.go`). The machine's broker, which holds the node token, adds `slotSecretShielded` to a renewal it forwards only for a workspace whose secret has been kept from the chat since the workspace's slot was created (`Slot.SecretShielded`, set when the slot is created and cleared by any start without that protection; `renewWorkspaceToken` in `packages/vm-agent/internal/machine/broker.go`). The Worker renews an own machine's token only with that marker, which only the broker can send, because the route also needs the node token; without it the answer is `MCP_TOKEN_RENEWAL_UNAVAILABLE`. A workspace created by an earlier agent version keeps its slot secret for its whole life, so it is refused even after a restart; the new workspace a sleep and wake creates has a new secret and renews. A broker from before this check sends no marker either. On an own Mac each workspace runs as its own macOS account, and that separation has not been shown to keep the workspace's credential from the chat, so the route does not serve it. The operating system check depends on the enrollment record having a single writer: only enrollment (`claimMachine` in `apps/api/src/services/machine-enrollment.ts`) writes a machine's reported facts, with the join code of the same install before the code expires, and a retry by that install keeps the operating system it joined with. A future route that updates a machine's facts must keep the operating system too. Refused runtimes keep the behavior they had before renewal existed: SAM tools end at the hard lifetime. The VM agent treats the refusal as "renewal is not available here": it does not retry, the session carries on, and if the agent is still running when the token's lifetime passes it records reason `renewal_unavailable_lifetime_passed`. A token the Worker refuses outright, or one whose renewal keeps failing, is recorded the same way (`renewal_refused_lifetime_passed`, `renewal_failed_lifetime_passed`). Renewal inside Instant is tracked as idea `01MAVHBM66HWR2MZ2EZGP0MKH1`, and on own Macs as idea `01MAW0S18AH1DVTBHE8R17RNNT`.

- **Upgrades.** Credentials minted before generations existed carry none. They keep working until the row's first rotation and are refused after it. A VM agent too old to accept the delivered token rejects the restart request before changing anything, and the restart fails with an explanation instead of reviving the previous runtime's credentials; such a workspace needs a new workspace or chat.

VM node rows are not rotated. A VM node's token is held only by the VM agent on the host, outside every devcontainer, and its generation stays empty; Instant nodes, whose token lives in the same container as the agent, rotate with their workspace, at wake and at sleep.

The VM agent passes none of its control-plane credentials (`CALLBACK_TOKEN`, `CALLBACK_TOKEN_FILE`, `BOOTSTRAP_TOKEN`) to the processes it starts, including the coding agent, git, compose and terminal commands. Every explicit child environment is built through `packages/vm-agent/internal/childenv`, and a test keeps raw `os.Environ()` out of the rest of the agent. After loading its configuration the agent removes the credentials from its own environment, so children started with an inherited environment get none of them either (`protectControlPlaneCredentials` in `packages/vm-agent/main_credentials.go`). In standalone mode on Linux (Instant and a person's own Linux machine) it also marks itself non-dumpable, so another process of the same user cannot read the agent's memory or its `/proc/<pid>/environ`. This start-up protection is Linux-only today: on a person's own Mac it is not in place (`packages/vm-agent/internal/childenv/harden_other.go`), and the Mac equivalent is planned work. On a person's own machine each workspace container starts through the agent binary's own init (`slot-init`, `packages/vm-agent/internal/machine/slot_init.go`) rather than Docker's `--init`: it marks itself non-dumpable before it starts the workspace's agent, removes the credentials from its own environment once the agent has started, and reaps child processes and forwards signals as an init does. Slot containers already running when the agent is updated pick this up when they next start.

A VM sleep and wake does not reuse the workspace ID: the wake creates a new workspace, and the sleeping one's credentials stay refused by the lifecycle check above. A copy taken from a running workspace still works while that same runtime runs, until it expires (`CALLBACK_TOKEN_EXPIRY_MS`, 24 hours by default); it cannot renew itself without the node's token.

Credentials that an agent process received when it started, such as the SAM AI proxy key, are not rotated inside the running process; the process picks up the current token the next time it starts. A runtime replacement always starts new processes.

Deletion-in-progress callbacks fail closed. A VM delete timeout is treated as
uncertainty, so the workspace remains `stopping` and callback routes reject its
normal effects. SAM records only throttled, bounded metadata (callback kind,
workspace/node identifiers, and rejection state); request bodies, prompts,
tool output, repository data, and credentials are never copied into this signal.

Destructive runtime requests are bound to a server-written node incarnation, the
exact provider credential reference used for provisioning, and a SHA-256
fingerprint of that encrypted credential generation. SAM rechecks the
workspace, node owner, project/session ownership, provider instance, and runtime
incarnation immediately before a VM-agent deletion request.

Deleting a managed VM does not depend on the credential that created it, so
rotating, re-saving or reconnecting a cloud credential never strands running
VMs (`resolveStrictNodeTeardownAuthority()` in
`apps/api/src/services/node-teardown-authority.ts`):

- While the provisioning credential still resolves to its exact generation, SAM
  deletes through it.
- Otherwise SAM uses the node owner's current credentials for that provider: the
  provisioning order for the node's own user and project (project, then user,
  then platform), the owner's user credential on its own for a project node,
  then every enabled platform credential for that provider. It never uses
  another user's or another project's credential.
- With a current credential, ownership is proven from the VM itself
  (`proveNodeInstanceOwnership()`). Immediately before the provider delete, SAM
  re-reads the instance and requires the recorded provider instance ID plus the
  exact SAM labels: managed, node, role, environment, installation and runtime
  incarnation. A missing, duplicated or different label preserves the VM, so a
  VM created before SAM stamped these labels is never deleted this way. This
  also covers a credential rotated to a different account whose VM identifier
  happens to collide: that VM is skipped and the next credential is tried.
- A credential that cannot see the instance is not proof the VM is gone. The
  node stays `destroying` with a named `cleanup_blocked_reason`
  (`teardown_credential_unavailable`, `teardown_instance_not_visible`,
  `teardown_instance_ownership_mismatch`,
  `teardown_ownership_scope_unavailable`, `teardown_delete_refused`,
  `teardown_deletion_unconfirmed`, or for a node with no server ID
  `teardown_credential_generation_changed` and `teardown_allocation_unresolved`
  from `reconcileStrictProviderlessVm()`) and SAM raises its operator alert
  (`recordNodeTeardownBlocked()` in `node-teardown-blocked.ts`), instead of
  retrying silently. A credential that could not be read at all (a transient
  storage or decryption failure) is an ordinary failure and is retried on the
  normal backoff, not reported as missing. A credential that can read the VM but
  is refused permission to delete it is skipped, and the next credential has to
  prove ownership again before its own delete
  (`deleteWithCurrentOwnerCredential()`).

For a managed node with no recorded server ID, SAM resolves only its pinned
credential generation (`reconcileStrictProviderlessVm()` in
`strict-node-providerless-reconcile.ts`). GCP recovery reads the unique name
`node-<lowercased node ID>` in the node's recorded zone. A matching VM must carry
the exact installation, environment, role, node and incarnation labels and
match its recorded type, zone and creation time. SAM re-reads it, records its
ID with an incarnation compare-and-set, then uses normal strict teardown.
The provider revalidates the immutable ID and ownership labels immediately
before both synchronous and asynchronous GCP deletion.

A name lookup returning not-found is absence proof only after provisioning's
recovery window, with no unsettled create attempt. `createNodeProviderVm()`
records each create's start and settlement in D1; a late attempt has its own
recovery window, independent of node age. An unsettled attempt after a worker
crash stays fail-closed and uses the existing owner/operator removal attestation
path. Existing nodes without attempt timestamps retain the original node-age
recovery window. Errors, malformed responses, changed identity and foreign
labels preserve the VM. Empty label-filtered inventory alone remains
inconclusive. Other providers use numeric/UUID lookup APIs and display names
that are not equivalent to GCP's unique zonal resource key; they retain their
existing ownership/inventory and attestation paths.

When recovery finds a destroying VM running, SAM stores
`destroying_vm_found_running` in its node lifecycle decision log before deletion;
exact-name absence is stored as `exact_name_not_found`. These observations
remain queryable if a later deletion fails. The existing
`node_destroying_too_long` anomaly reports unfinished teardown from stored node
state (`fleet-ops/anomalies.ts`).

The cleanup cron does not wait for a provider's long-running delete. GCP deletes
an instance through an operation that runs from about 20 seconds to a few
minutes, longer than one cron attempt may take. For a provider that supports it
(GCP today), the cron starts the deletion and returns
(`sendProviderDeletion()` in `apps/api/src/services/node-provider-deletion.ts`):

- The ownership proof and incarnation fence above run first, unchanged.
- Before the DELETE is sent, SAM writes a record of it on the node row
  (`nodes.provider_deletion_requested_at`, `nodes.provider_deletion_json`),
  bound to the node's provider instance ID and runtime incarnation. A delete cut
  off mid-flight can still be confirmed, or shown never to have arrived.
- Sending the DELETE is not proof. On a later tick the
  `provider_deletion_confirm` phase reads the provider's own record of that
  deletion (`confirmPendingProviderDeletion()`): for GCP, the zone's delete
  operations whose `targetId` is the instance's numeric ID
  (`getGcpInstanceDeletionStatus()` in `packages/providers/src/gcp-deletion.ts`).
  Termination proof is written only when that record shows a completed,
  error-free deletion of that exact instance. "Not found" through a current
  credential is still never proof.
- If the provider has no record of the delete, or the delete failed, the record
  is cleared and the next attempt runs the guarded teardown again. A deletion
  still unconfirmed after `operations.nodeProviderDeletionConfirmMaxMs` (30
  minutes by default) is reported as `teardown_deletion_unconfirmed` with the
  operator alert, and is checked again only after the one-hour failure backoff.

Providers whose delete call already returns once the provider accepts it
(Hetzner, DigitalOcean, Vultr, Infomaniak, Scaleway) keep the single-step path.
Interactive deletes (owner **Delete Node**, NodeLifecycle stop) still wait for
the provider.

## Credential Encryption

User credentials are encrypted at rest using **AES-256-GCM**:

```
Encrypt: plaintext + ENCRYPTION_KEY → { ciphertext, iv }  (stored in D1)
Decrypt: { ciphertext, iv } + ENCRYPTION_KEY → plaintext   (on-demand)
```

Each credential gets a random initialization vector (IV), ensuring identical plaintext values produce different ciphertext.

### GCP credential handling

GCP WIF configuration and uploaded service-account JSON use the same versioned credential boundary. Existing unversioned WIF records are normalized when read. Service-account JSON is validated as a Google `service_account` key with an importable PKCS#8 RSA private key; uploaded `token_uri` and other endpoint fields are ignored.

The complete source credential is encrypted at rest with AES-256-GCM. SAM signs short-lived RS256 assertions and exchanges them only at the fixed Google OAuth token endpoint. Derived Google access tokens are cached in KV only until their returned expiry minus a safety buffer; they are never persisted as primary credentials. Cache identity includes the authentication mode and WIF or private-key identity, so switching modes or rotating a key cannot reuse a prior token.

Save and rotation verify the selected Compute zone before one D1 transaction updates the user's stored credential in place and replaces its composable copy. The stored credential keeps its id, which the compute pool's account and every node placed from it are keyed on, so a re-save does not reset pool choices or orphan running machines (`replaceUserGcpCredential()`). A failed verification or transaction leaves the previous credential intact. Disconnect removes SAM's encrypted copies and cached derivatives but does not revoke a Google-managed service-account key.

#### One owner per workload identity pool

SAM signs an identity token for whatever pool a stored WIF credential names, so the pool's own trust must not be the only control (`assertGcpWifPoolOwnership()` in `apps/api/src/services/gcp-wif-pool-ownership.ts`). An owner is one SAM user, whose user-level and project-scoped credentials may share a pool, or the installation, which owns platform credentials. A WIF credential may name a pool (`gcpProjectNumber` + `wifPoolId`) only when:

- no credential of a different owner names it (deployment credentials count for the user who connected them), and
- the pool is unclaimed or claimed by the same owner. The first owner whose credential names a pool claims it (`gcp_wif_pool_claims`; the primary key decides concurrent claims). **A claim outlives the credential.** Deleting or re-pointing a credential in SAM leaves the trust an earlier setup granted in Google, so it does not free the pool for someone else. An operator releases a claim once that Google-side trust is gone (see the self-hosting guide).

Where it is enforced:

- **At save**: `POST /api/credentials`, the Google setup routes, project cloud credentials, composable credentials and admin platform credentials return `409 GCP_WIF_POOL_OWNED_BY_ANOTHER_OWNER`. Guided setup and deployment setup check the pool after reading the project number and before they change anything in Google. Deployment pools are claimed when their setup runs; migration 0262 claims existing ones (a pool with more than one owner gets no claim and stays refused for both).
- **Before a delete or a switch to a key**: removing a user, project, composable (cloud-provider) or GCP platform cloud credential, or replacing a user's WIF connection with a service-account key, first indexes and claims every unseen credential (`reconcileGcpWifPoolIndex()`), so a disconnect made before any other check after this release still leaves its pool claimed. Deleting a project that holds GCP cloud credentials does the same before the cascade. SAM has no account-deletion route.
- **At token exchange**: the same check runs before SAM signs the identity token (`exchangeGcpWifAccessToken()` in `gcp-sts.ts`), so credentials saved before the check existed are refused too. The owner is the stored credential's owner, so a project member using another member's project credential still works. Refusals log `gcp_wif_pool.cross_owner_refused` at warn level. The exchange also refuses a project number with a leading zero, and a provider ID or service-account email that could alter the STS audience or the impersonation URL.
- Pool identities sit inside encrypted payloads, so the Worker keeps an index (`gcp_wif_pool_index`, migration 0262) of the pool each stored credential names, keyed by the row's IV. Each check first indexes rows it has not seen, in the same D1 batch as the read of the pool's holders, so a writer that skips the index, a rotation or a deletion cannot leave it stale. With nothing new to index a check is one D1 round trip with no decryption. A row that cannot be decrypted is recorded as unreadable, logged, and tried again after `gcpWif.poolIndexUnreadableRetryMinutes`. Until it is read, it might name any pool, so a new credential of another owner cannot make the first claim of an unclaimed pool (`503 GCP_WIF_POOL_OWNERSHIP_UNRESOLVED`, logged at error level with the unreadable rows). Credentials that are already stored are claimed when they are indexed and keep working, so one bad row cannot refuse existing users. An operator fixes the key or removes a permanently corrupt row. If newly saved rows cannot be indexed within `gcpWif.poolIndexMaxQueriesPerCheck` SQL statements (a page shrinks to fit) or before `gcpWif.poolIndexBudgetMs` (a soft limit on starting another page), or D1 fails or returns an unexpected result while the check runs, it refuses (`503 GCP_WIF_POOL_INDEX_UNAVAILABLE`) rather than trust a partial index; progress is kept, so the next check continues.

The Google side is scoped as well. User-level guided setup creates a provider whose condition is `assertion.iss == '<issuer>' && assertion.user_id == '<userId>'` and grants the service account only to `principalSet://.../workloadIdentityPools/<pool>/attribute.sam_user/<userId>`. Deployment setup uses `assertion.project_id` and `principal://.../subject/project:<projectId>` (`wifAttributeCondition()`, `wifServiceAccountMember()` in `gcp-wif-setup.ts`). For a user's own credential, user-level or project-scoped, SAM signs `user_id` as the credential owner's id (`gcpIdentityTokenUserId()`), so both match the user-scoped provider. `project_id` (and `sub = project:<id>`) is a SAM project the caller acts for; when the token acts for no SAM project, SAM signs the credential's own Google project as `gcp-project:<id>` (`gcpIdentityTokenProjectId()`), so a value the credential's owner typed can never pass for another user's SAM project at a deployment provider. Platform credentials sign `platform:<userId>` and need a pool their installation configured; guided setup does not create one. Setups before this change used an issuer-only condition and a `pool/*` binding. Re-running setup writes the scoped condition onto the configured provider, creating it or updating it in place (with the default per-installation provider ID, an older shared `sam-oidc` provider is left in Google with its issuer-only condition; the narrowed binding still admits a token through it only when its `user_id` maps to that user, which SAM signs only for the credential owner's own pool, and an operator can delete it), and removes the `pool/*` member from the service account, including a conditional grant (the policy is read as version 3), keeping other members and IAM conditions.

Residual risks:

- **Pools SAM has never recorded.** The Worker check protects every pool a stored credential has ever named, including after a disconnect. It cannot protect a pool SAM has no record of whose Google trust is still issuer-only with `pool/*` (a guided setup from before this change whose credential was removed before this release, or a platform pool created in Google before the platform credential is saved). Whoever names such a pool first claims it, and that is impersonation, not only denial of service. Re-run setup for old connections, and save a platform credential as soon as its pool exists. Probing Google for issuer-only trust before a first claim is tracked in `tasks/backlog/2026-11-19-gcp-wif-probe-open-providers-before-claim.md`.
- **First claim wins.** A user who knows another person's Google Cloud project number can save a credential naming that pool before its owner connects, which blocks the owner's setup or the platform credential. The `409` also tells the caller that another SAM owner uses that project. An operator resolves a squat by deleting the squatting credential and then the claim.
- **First reconciliation after an upgrade.** Stored credentials are claimed in the order SAM indexes them. If a cross-owner pair already existed before this release and the row of the user who set up the pool cannot be decrypted at that moment, the other owner's row can take the claim. The production audit for this release found no cross-owner pairs. Self-hosters upgrading with a broken encryption key should fix the key before the first GCP use.
- **Cached tokens.** The check runs when SAM mints a token, not on a token-cache hit, so a token minted before a conflict appeared stays usable until `GCP_TOKEN_CACHE_TTL_SECONDS` ends.

## Workspace Connection Authentication

Chat and boot-log WebSocket connections use short-lived JWTs:

1. Browser requests a workspace connection token: `POST /api/workspace-connection/token`
2. API signs a JWT with the workspace ID and user ID
3. Browser connects: `wss://ws-{id}.domain/agent/ws?token=...`
4. Worker verifies the token (or the browser's session cookie), then proxies the WebSocket to the VM Agent with a token of its own: the same workspace, user and expiry, signed again without the browser's control-plane session claim (`setNodeConnectionToken` in `apps/api/src/routes/workspace-node-token.ts`, `signWorkspaceConnectionTokenForNode` in `apps/api/src/services/jwt.ts`). The Worker refuses that token if it is presented back to it, because it carries no live session.
5. VM Agent validates the JWT against the API's JWKS endpoint (`/.well-known/jwks.json`)

Requests to the agent itself lose the control-plane cookies (`better-auth.*`, `sam_port_access`) and the `Authorization` header; the agent's own `vm_session*` cookie and unrelated cookies are forwarded. Port requests (`ws-{id}--{port}`) go to the user's application and keep its `Authorization` header, while every SAM auth cookie is removed (`stripNodeRequestCredentials` in `apps/api/src/lib/preview-cookies.ts`). The same rules apply to Instant workspaces and to the self-hosted WebSocket gateway.

## Bootstrap Security

When a new VM starts, cloud-init receives only the short-lived bootstrap/callback material needed to contact the control plane; long-lived provider and repository credentials are fetched through the bootstrap exchange:

1. API creates a one-time bootstrap token (cryptographically random, 15-minute default expiry)
2. Cloud-init starts the VM Agent with control-plane metadata and stores callback JWT material in a root-only file rather than the systemd environment
3. VM Agent redeems the token: `POST /api/bootstrap/{token}`
4. API returns the full configuration and encrypted credential payloads needed for the node
5. Token is invalidated after use

## VM TLS Certificates

Tunnel nodes, the default, need no Origin CA certificate. Nodes on the deprecated public-IP transport use per-node Origin CA key material rather than a platform-shared private key:

1. The API Worker passes a node-scoped certificate endpoint into cloud-init (`apps/api/src/services/nodes.ts`).
2. Cloud-init generates `/etc/sam/tls/origin-ca-key.pem` locally on the VM, creates a CSR, and posts only that CSR to `POST /api/nodes/:id/origin-ca-certificate` with the node callback JWT (`ORIGIN_CA_BOOTSTRAP_RUNCMD` in `packages/cloud-init/src/template-ingress.ts`).
3. The API Worker verifies the callback token is node-scoped and matches `:id`, then signs the CSR through Cloudflare Origin CA using `CF_API_TOKEN` (`apps/api/src/routes/node-lifecycle.ts`, `apps/api/src/services/origin-ca-certificates.ts`).
4. The VM stores the returned certificate at `/etc/sam/tls/origin-ca.pem` and starts the VM agent with `TLS_CERT_PATH` and `TLS_KEY_PATH`.

Instant (cf-container) nodes never terminate TLS, so the route refuses them with `403` (`apps/api/src/routes/node-lifecycle.ts`). For the same reason the node heartbeat records no address and creates no backend DNS record for an Instant node, which is reached only through its Durable Object (`applyHeartbeatIp` in `apps/api/src/routes/node-heartbeat-ip.ts`).

The certificate hostnames remain wildcard-scoped (`*.BASE_DOMAIN`, `*.vm.BASE_DOMAIN`, and `BASE_DOMAIN`) so existing `ws-*` and `{node}.vm` routing continues to work. The private key is no longer shared across nodes or embedded in static cloud-init user-data. Each node receives a distinct private key and short-lived certificate, with `ORIGIN_CA_CERT_VALIDITY_DAYS` defaulting to 7 days.

### Preview credential isolation

Forwarded HTTP and WebSocket applications never receive SAM preview cookies, VM session cookies or valid SAM Bearer credentials. Application cookies and application Authorization headers remain available, except for reserved SAM cookie names. The Worker authenticates preview access and injects a workspace-scoped token; the VM agent consumes that token before forwarding. Redirects return to the browser without the Worker following them against the agent hostname.

### Workspace session cookies

The VM agent turns a valid workspace connection token into a session so a browser on the workspace host can make follow-up requests. It answers with two cookies, `vm_session_<workspaceId>` and the older unscoped `vm_session` (`SessionManager.SetCookieForWorkspace` in `packages/vm-agent/internal/auth/session.go`).

- **Host-only.** Both cookies carry no `Domain` attribute, so the browser sends them only to the `ws-<id>` hostname that set them, never to `app.`, `api.`, another workspace or a port host. They are `HttpOnly`, `Secure`, `SameSite=Strict` and `Path=/` (`SessionManager.sessionCookie`).
- **Bounded by the token.** A session ends at the earliest of `SESSION_TTL` (24 hours by default), the token's own `exp` and its `sessionNotAfter` claim (`sessionExpiry`). A browser whose session has ended presents a fresh token; the web app attaches one to every agent request and refreshes it before it expires (`apps/web/src/hooks/useTokenRefresh.ts`).
- **Older agents.** Agents built before this rule set the cookies for the whole base domain. The Worker rewrites every `vm_session*` cookie on a workspace-host response to host-only, and expires a domain-wide copy of any `vm_session*` cookie the browser sent or the agent set. This applies to every response a workspace host returns: ordinary responses and WebSocket upgrades from VM and Instant runtimes, and the Worker's own answers such as a rejected token, a missing or stopped workspace and a refused agent redirect (`scopeWorkspaceSessionCookies` in `apps/api/src/lib/workspace-session-cookies.ts`, applied by `workspaceSubdomainProxy`). It does not apply to a WebSocket that a self-hosted box's Caddy carries itself after asking the API. Agent redirects are refused (`refuseNodeRedirect` in `apps/api/src/routes/workspace-node-redirect.ts`). Port-host responses that pass through the Worker keep dropping every `Set-Cookie`. An older agent does not end a session when its token expires: it keeps it for up to `SESSION_TTL` (or until `sessionNotAfter`, where it supports that claim) or until the node is replaced.

### Tunnel Ingress Nodes

Cloud-init and the VM agent also support a node that is reachable only through an outbound Cloudflare Tunnel connector. A node is in this mode when cloud-init receives `cloudflareTunnelToken`. This is the default for new managed VMs: the control plane creates one tunnel per managed VM incarnation, workspace and deployment nodes alike, and journals its ownership before provisioning (selected by `resolveManagedNodeTransport` in `apps/api/src/services/node-tunnel-config.ts`; created and journaled by `ensureNodeTunnelForProvisioning` in `apps/api/src/services/node-tunnel-provisioning.ts`). When `VM_AGENT_TRANSPORT` is unset, the control plane first asks Cloudflare whether its token may create tunnels; a refusal keeps that VM on direct ingress and records a warning naming the missing permission only while the installation has never created a Cloudflare tunnel (`readTunnelHistory` reads the tunnel journal, which outlives deleted nodes, plus `nodes.tunnel_id`; own-machine tunnels count because they use the same token); after that, or if that history cannot be read, a refusal fails the attempt with an error row in Admin → Errors instead of moving the VM to a public address, and an unclear answer fails the attempt rather than choosing either transport (`resolveNewManagedNodeTransport` in `apps/api/src/services/node-transport-default.ts`). An explicit `cloudflare-tunnel` never falls back, and an unknown value fails closed. Direct ingress (`vm-public-dns`) is deprecated; existing direct-ingress nodes and instant-container routing retain their transports. On a deployment node the tunnel carries only the VM agent connection: its app routes still reach Caddy on ports 80 and 443 over the public IP, so the firewall leaves those ports open while dropping the agent port, the tunnel listener and SSH.

- The node receives only its own connector run token, never an account API token. Cloud-init writes it to `/etc/sam/cloudflared/tunnel-token` (mode `0400`, owned by the connector's system user) and skips Origin CA bootstrap entirely (`TUNNEL_BOOTSTRAP_RUNCMD` in `packages/cloud-init/src/template-ingress.ts`).
- Cloud-init installs a pinned `cloudflared` release only after its SHA-256 matches the value recorded for that architecture (`CLOUDFLARED_RELEASES` in `packages/cloud-init/src/tunnel.ts`), then applies the firewall before the VM agent starts. In tunnel mode the firewall drops inbound IPv4 and IPv6 traffic to the agent port, the tunnel listener port and SSH, allows Docker bridges to reach the agent port, and does not allowlist Cloudflare IPs. The rules live in a dedicated `SAM-TUNNEL-INGRESS` chain replaced by one `iptables-restore --noflush` transaction per address family (the existing INPUT jump is checked before the restore starts, because the restore holds the xtables lock), so re-applying (daily cron, provisioning, every VM agent start via `ExecStartPre`) never leaves a window without them, and the VM agent does not start if the firewall fails. It fails closed when the host has a global IPv6 address but `ip6tables` is unusable (`TUNNEL_FIREWALL_WRITE_FILE` in `packages/cloud-init/src/template-ingress.ts`).
- The VM agent serves the connector on a separate listener bound to `127.0.0.1` (`VM_AGENT_TUNNEL_ENABLED`, `VM_AGENT_TUNNEL_PORT`, default `8444`). Every request on it is classified as relayed before routing (`classifyTunnelIngress` in `packages/vm-agent/internal/server/tunnel_ingress.go`). The connector reaches the agent from loopback, so this classification is what refuses the node-local Git credential helper bearer (see Workspace Git credential exchange below) on the tunnel listener. Tunnel requests use the same JWT, session and callback-token checks as before.
- `sam-cloudflared.service` runs as an unprivileged system user and starts only after the tunnel listener answers `/health` (`TUNNEL_WRITE_FILES` in `packages/cloud-init/src/template-ingress.ts`). The tunnel's ingress service must be `http://127.0.0.1:<VM_AGENT_TUNNEL_PORT>`. The main agent port is never a valid tunnel target.

### Reverse-Tunnel Ingress Nodes (Self-Hosted)

A self-hosted control plane boots workspace and deployment nodes in a third mode, selected when cloud-init receives a non-empty `reverseTunnelCredential` (`isReverseTunnelMode` in `packages/cloud-init/src/reverse-tunnel.ts`; the Cloudflare deployment never sets it). `isTunnelMode` in `packages/cloud-init/src/tunnel.ts` is true for both tunnel modes, because they share the same firewall, the loopback tunnel listener and its classification as relayed traffic, and both skip Origin CA bootstrap.

- The node receives only its own lease credential, an HMAC derived per lease, node and incarnation (`apps/api/src/selfhost/reverse-tunnel/`). Cloud-init writes it only to `/etc/sam/frpc/credential.env` (mode `0400`, root), which systemd reads into the connector's environment; `frpc.toml` refers to it through frp's environment template and holds no secret. Validation errors never echo it.
- Cloud-init installs a pinned frpc release only after its SHA-256 matches the value recorded for that architecture (`FRPC_RELEASES` in `packages/cloud-init/src/reverse-tunnel.ts`), then applies the tunnel firewall before the VM agent starts. A failed install reports the `frpc_install` boot-failure reason.
- In this mode the firewall also drops 80 and 443. A deployment node's Caddy binds loopback only and does no ACME. Its app traffic enters through the control plane's Caddy, which asks the Worker for every request whether the hostname is a route of the environment's latest release on that environment's live node (`authorizeAppRouteRequest` in `apps/api/src/selfhost/reverse-tunnel/app-route.ts`). The request then crosses the same frp proxy to the agent's app-ingress route (`handleDeploymentAppIngress` in `packages/vm-agent/internal/server/app_ingress.go`). That route needs an app-ingress token (audience `node-app-ingress`, bound to that node and that hostname, 300 s by default; `app-route-token.ts`), which no other agent route accepts, and refuses a hostname the node has not applied.
- `sam-frpc.service` runs as an unprivileged system user, starts only after the tunnel listener answers, and dials the control-plane host over `wss` on its public HTTPS port, verifying the certificate against the system CA store. It exposes only the tunnel listener, as one TCP proxy on the leased loopback port of the control-plane host (`REVERSE_TUNNEL_WRITE_FILES` in `packages/cloud-init/src/template-reverse-tunnel.ts`).

### Workspace Git credential exchange

Git inside a workspace authenticates through a credential helper that asks the VM agent's local `/git-credential` route for a short-lived repository token; the agent exchanges it with the control plane using the workspace's callback token, which the helper does not carry. A node runs one user's workspaces, which can belong to different projects, so the route must not let one workspace obtain another's token.

- Each workspace's helper embeds its own random exchange bearer. The agent keeps only its SHA-256 digest in an owner-only file and compares in constant time (`ValidateGitCredentialExchange` in `packages/vm-agent/internal/bootstrap/git_credential_exchange.go`). A request is accepted only with the bearer of the workspace it names, or with that workspace's callback token (`gitCredentialCallbackToken` in `packages/vm-agent/internal/server/git_credential.go`). A bearerless request is refused, whatever its peer address.
- The helper bearer is node-local: it is accepted only from a loopback or private peer on a request no proxy or tunnel relayed (`isDirectLocalGitCredentialExchange`). It is never forwarded to the control plane.
- The bearer lives as long as the workspace. A rebuild, restart, recovery or snapshot restore reuses it, because a running devcontainer keeps the bind-mounted helper it started with (`ResolveGitCredentialExchangeToken`). A helper whose bearer the digest does not accept is reinstalled (`ensureGitCredentialHelper` in `packages/vm-agent/internal/bootstrap/bootstrap.go`). Deleting the workspace removes the helper and digest.
- Instant workspaces run the same check inside their container, keyed to the container's single workspace (`ConfigureStandaloneGitCredentialHelper` in `packages/vm-agent/internal/server/standalone_git.go`).
- The bearer protects against code that stays inside its devcontainer. Code that reaches the VM host (a privileged container, which nested Docker requires, or a repository `mounts` entry) can read other workspaces' helpers there. That is consistent with the node VM, not the devcontainer, being the isolation boundary; a node runs only one user's workspaces.

### Machines People Add Themselves

A person can add a Linux machine or a Mac they already have to a compute pool (`apps/api/src/services/machine-enrollment.ts`, `packages/vm-agent/internal/machine`). SAM rents and controls the other nodes; this one belongs to its owner, so two directions need protecting: SAM from the machine, and the machine from the work SAM sends it.

**The owner trusts the installation.** The service on the machine runs as root and replaces itself with the version the installation asks for (`update` in `packages/vm-agent/internal/machine/run.go`), as the agent on a rented machine comes from the installation too. Whoever operates the installation can therefore run anything on a machine that joined it. Add a machine only to an installation you would give an administrator account on it.

**Joining.** A signed-in person creates a join code. An agent sign-in session cannot (`rejectAgentSignInSession` in `apps/api/src/routes/machines.ts`), because the machine would outlast it. It is random (256 bits), valid for 15 minutes by default, and works for one machine. The machine trades it for its identity: a node row with `node_class = 'user-owned'`, its own Cloudflare Tunnel, a node callback token and a machine key. SAM stores only SHA-256 digests of the code and the key. The conditions (unused, unexpired, under the person's machine limit) are part of the writing statement, so two machines racing with one code leave one machine (`claimMachine`). When the code is used, SAM checks again that the person who made it is active and may still add to that pool (`requireMayStillAdd`). The command hands the code over through a pipe (`apps/api/src/routes/machines.ts`), because the other users of a computer can read the command line of every program. The machine spends the code before it downloads anything large.

**Credentials.** The machine key opens five routes. One returns a new node callback token (`refreshMachineToken`), says which chat files on the machine are no longer wanted (`keptFilesRules`), and names a tool update that waits for the machine. Two take such an update and report how it ended. The last two are for the machine's own [lock](/docs/guides/own-machines/#lock-updates-with-a-passkey-that-the-machine-checks): they fetch a new passkey of its owner and say what the lock is now. The key exists because a machine can be off for longer than a callback token lives. Suspending the owner stops new tokens. Removing the machine in SAM deletes its record, which ends the key; the callback token then fails as well. The machine's service then stops every workspace on it the next time it reaches SAM, about a minute later if it is online (`stayRegistered` and `settleSlot` in `packages/vm-agent/internal/machine`). SAM cannot stop or erase anything on a machine it no longer reaches: the service, and the files its workspaces left, stay until someone runs `sudo /opt/sam/bin/vm-agent machine uninstall` there. A user-owned node is refused an Origin CA certificate (`apps/api/src/routes/node-lifecycle.ts`).

**Who can use it.** The pool columns on the node row are its only membership, so a machine is in one pool. Work reaches it only for the person who added it, and in a project's pool only for that project (`buildMachineMembershipSql` in `apps/api/src/services/placement-authority.ts`). Adding to a project's pool needs a project owner or admin. A pool that has only machines, and never had a cloud account, decides nothing for people without a machine in it: their work uses the next pool as if it did not exist (`poolServesSql` in `apps/api/src/services/capacity-pool-precedence.ts`).

**On the machine.** One root service holds the credentials. It downloads Node.js and the tunnel connector by a pinned checksum and Docker images by digest or tag; its own new versions come from the installation over HTTPS and replace the old one only after they answered with the expected version. Coding agents are installed by a container that can write only to their directory, or on a Mac by a separate user. That user can also write to the folders open to every user, such as `/tmp`; the service ends its processes and deletes the files it left there (`Warm`).

**Updating the owner's tools.** From the machine's page its owner can have Docker updated (`apps/api/src/services/machine-tool-updates.ts`, `packages/vm-agent/internal/machine/host_tools.go`). This runs as root, so it is kept narrow:

- _What can be asked._ SAM sends a request ID and a name, `docker`. No command, package, version, address or option travels. The updates that exist are compiled into the service on the machine (`toolUpdaters`), which refuses any other name. It starts `apt-get` directly with fixed arguments and a fixed environment, never through a shell.
- _Who can ask._ The person who added the machine, from the app's own origin, with a second factor used in the last two minutes by default (`assertSecondFactorProved`). An account without one is refused, unlike on other pages that ask again. One proof starts one update: the session and the moment of the proof are a unique column. The app asks for a new proof each time (`useStepUp` with `always`), but the server accepts any proof of that session from the last two minutes, so someone who holds a stolen session at that moment could use it first. An agent sign-in session cannot ask, nor can a session made from an API token until it has used the second factor itself, so the token alone is not enough. The person gets an email for every request if the installation can send email (`security-alerts.ts`).
- _New second factors._ Someone who got into an account could add a passkey or authenticator app of their own, or generate recovery codes. So nobody can ask for 24 hours after any of them was added, removed or replaced (`users.two_factor_changed_at`, `machines.toolUpdateFactorHours`). If the installation can send email, the one about that change gives the owner this time to react. An administrator can lengthen the wait but not go below 24 hours: otherwise a stolen administrator session could remove it first.
- _How it reaches the machine._ The machine collects the request over the connection that it opens itself. A request is for one machine, runs out after ten minutes by default, and is taken once (`takeToolUpdate`), so an old answer that arrives again starts nothing. It can only be taken while the session that asked is signed in and no factor has changed since, so signing out, a reset or a changed factor takes it back. None can be taken while updates are turned off.
- _What it may change._ A fixed list of Docker's packages, from sources that the owner set up. `apt` checks their signatures, except for a source that the owner marked as trusted themselves. The machine simulates the installation first (`readPlan`), and stops if it would install, change or remove anything else, or if the owner held one of Docker's packages. It then installs exactly the versions it simulated, and checks that Docker answers.
- _While it runs._ It has a systemd unit of its own, so a restart of SAM's service does not cut it off. A shutdown of the machine stops the preparations but waits up to 20 minutes for an installation that has begun (`TimeoutStopSec` in `startToolUpdate`). No workspace starts and the service does not replace itself in that time, for up to 30 minutes (`toolUpdateHoldsChats`).
- _The optional lock._ Who may ask is checked by SAM alone. With a lock, the machine also checks a passkey itself before it takes a request (`openLock` in `packages/vm-agent/internal/machine/lock.go`), so neither a taken-over account nor changed data in SAM is enough. The public keys are in a file that only root can write. The passkey signs the machine's ID, the tool and a random value from the machine, which counts once. The machine accepts a signature only from the app's own address and only if the person was verified, for example by a fingerprint or PIN. The page never lets the passkey prompt of a sign-in sign anything longer or shorter than 32 bytes (`verifyWithPasskey` in `apps/web/src/lib/api/two-factor.ts`). What a lock asks to sign is always longer, so SAM cannot collect such a signature there. A signature that the machine never took, for example because it was offline, stops counting after an hour at the latest. Until then someone who can change data in SAM could use it, once and only for that tool on that machine.
- _How a passkey gets onto the machine._ `machine lock` needs root there and shows a random 80-bit code in its terminal. The page signs the new passkey with it (`apps/web/src/lib/machine-lock.ts`) and never sends the code, so SAM can carry the passkey but not swap it (`apps/api/src/services/machine-lock.ts`). SAM stores and shows only a hash of what identifies the set-up. Only `machine unlock` and removing SAM from the machine, both as root, take the lock off. A lock file that cannot be read keeps the lock shut. While there is a lock, the service refuses a version of itself that does not know it (`keepsLock`), for example after an installation went back to an earlier release. So does the command that adds a machine, when somebody runs it again there (`buildMachineInstallScript`). The command of an installation that itself went back to a release from before the lock cannot check that.
- _What it does not protect against._ Whoever operates the installation, as above, also with a lock: they serve the page and the service's own updates.

On Linux every workspace gets two containers of its own (`packages/vm-agent/internal/machine/container.go`):

- The workspace runs as an ordinary user in a container with its own network and its own directory. It has no capabilities and cannot gain any (`--cap-drop ALL`, `no-new-privileges`), so `sudo` does not work in it. Root in this container would be the machine's own root behind a few walls, and the second container has looser ones. It is not given the machine's Docker socket, other files, or the node token. Its agent holds a secret that the service accepts only for that workspace's own calls (`broker.go`). As on a rented machine, code in a workspace can read that workspace's own callback token.
- Docker for the workspace's own containers runs in the second container without root rights on the machine. That container has no system call filter and sees all of `/proc`, because the kernel features that nested containers need are otherwise blocked. It keeps only the two capabilities that give containers their own user ids (`SETUID`, `SETGID`). An agent is root inside the containers it starts, and an ordinary user outside them. On systems that restrict user namespaces (Ubuntu 23.10 and later) SAM adds one AppArmor profile, `sam-inner-docker`, that permits them for this container.
- The files of a sleeping chat stay in its own directory on the machine (`keepFiles` in `packages/vm-agent/internal/machine/keeping.go`), up to seven days by default. Other workspaces cannot read them; the machine's administrator can, and so can anyone who gets hold of its disk. SAM's own credentials for the workspace, and the sign-in files it writes for the agent, are deleted first (`stripSlot`). Everything else in it stays, also secret files that a project, profile or skill adds, and whatever the agent itself signed in to. The clean-up runs as root and opens the directory so that no link a workspace leaves in it can lead out.
- The cloud metadata network (`169.254.0.0/16`) is unreachable. The workspace's agent waits until that is so before it runs anything (`awaitMetadataBlock`).

**On a Mac** there are no containers, because Apple's build tools do not run in them. Every workspace is a hidden user of its own instead (`packages/vm-agent/internal/machine/accounts.go`):

- The user is alone in its group, has no password and no login shell, and belongs neither to `staff` nor to the administrators. It cannot open other workspaces or the service's credentials, nor the home folders of the people who use the Mac, as long as those are closed to other users. macOS closes new ones; those of older accounts can be open. The install command names those under `/Users` that are open at that moment, and how to close them (`openHomes`).
- When a workspace stops, the service ends every process of its user. When a chat ends, the service deletes its files, also locked ones and those it left in the folders that macOS opens to every user (`clearAccount`, `vacate`). It does not search folders elsewhere that the owner or another program opened to everybody. The user itself stays, without files or processes, for the next chat: macOS lets a background service make users but not delete them, and SAM does not ask for the "Full Disk Access" that would allow it. macOS also keeps the service from deleting a few folders of the user, such as `Pictures` and `Library/Preferences`. The service deletes the files in them, and the empty folders stay. What Apple's developer tools keep in `Library/Containers` is closed even to the service, so it stays as well. If the service can open a file that is left, the chat does not count as deleted, and it tries again (`onlyGuardedLeft`). In `/private/var/folders`, macOS keeps its own list of the user's apps, which neither the user nor the service can read. Uninstalling deletes the users and these folders.
- The packet filter refuses these users the cloud metadata network, as on Linux. A workspace's agent listens on a socket in the workspace's own folder. For every connection the service asks macOS which user is listening, and sends nothing if it is another one (`Dial`). A workspace's own secret is needed to use its connection to SAM. All workspaces share the Mac's network otherwise.
- The service runs as root next to folders that a workspace can change at any moment. It gives a workspace folders only, never what a link or a second name of a file points to (`giveFolder`, `give`), and writes nothing in there itself while the workspace could redirect it.
- There is no sandbox around the user: Xcode runs Swift macros in a sandbox of its own, and macOS refuses one inside another.

**Limits to know about:**

- A workspace can reach what the machine can reach, including the owner's home or office network, and services on the machine that listen on all addresses.
- The boundary is Linux containers, not a virtual machine. A kernel flaw could let a workspace out, and it would then be on the owner's own machine. On a Mac the boundary is weaker, that between two users of one computer: a workspace can read what every user may read, such as installed programs and files in `/Users/Shared`, see which programs run and the whole command line of each, and connect to anything that listens on the Mac itself, also to a program of another workspace. It can also take a port that another workspace was about to use, and answer there in its place. What a workspace makes in a shared place such as `/tmp` is closed to the others, unless a program opens it on purpose (the `umask` in `accountLauncher.Start`). SAM puts no secret of a workspace on a command line, but an agent that types one into a command shows it to the others. Do not add a machine that holds something no agent of yours may touch.
- On Linux, inside a workspace, `docker run --privileged` cannot change the machine, and memory limits on inner containers have no effect.
- An agent cannot install system packages in the workspace itself (`sudo apt install`). On Linux it can in a container it starts, and everywhere it can install tools into its home directory.
- The repository's own devcontainer is not built. On Linux every workspace uses SAM's default image.

### Legacy Origin CA Rotation

Deployments created before the per-node CSR model may have running nodes that still hold a broadly distributed wildcard `ORIGIN_CA_KEY`. Rotate that legacy material by draining or deleting old nodes, deploying the per-node certificate model, revoking the old wildcard Origin CA certificate in Cloudflare SSL/TLS → Origin Server, and removing any manually configured `ORIGIN_CA_CERT`/`ORIGIN_CA_KEY` Worker secrets. New nodes do not require those Worker secrets.

## Interactive HTML Preview Isolation

Interactive previews are a no-network execution tier for single-file HTML library artifacts:

1. The authenticated app requests a short-lived URL only after project access and file scope are checked (`apps/api/src/routes/library.ts`).
2. The API signs the project, file, file version, and expiry into a path prefix with a deployment-owned HMAC key (`apps/api/src/services/interactive-preview.ts`).
3. `preview.BASE_DOMAIN` is dispatched before session middleware. It never reads session cookies (`apps/api/src/index.ts`, `apps/api/src/routes/interactive-preview-host.ts`).
4. Every response CSP includes `sandbox allow-scripts`, giving scripts an opaque origin even when opened directly, and denies connections, workers, objects, base URLs, and forms.
5. The app renders an `allow-scripts`-only iframe sandbox. Same-origin, forms, popups, downloads, and top navigation are never granted.

The preview starts as soon as a user opens the artifact (`apps/web/src/components/library/InteractiveHtmlPreview.tsx`). Opening the file is itself the deliberate user action — scripts still never execute passively while scrolling a chat timeline, because the document card only mounts the preview once clicked (`apps/web/src/components/project-message-view/tool-cards/DocumentCard.tsx`). The isolation above, not a confirmation prompt, is what contains the artifact: it runs on a separate origin with an opaque origin, no cookies or storage in scope, and no network egress, so there is no credential or exfiltration path to consent to.

The dedicated origin contains iframe-policy regressions; the CSP sandbox header protects direct-open links. Preview is deliberately absent from credentialed CORS and BetterAuth trusted origins, and responses never set cookies.

## Agent-Written Files and Diagrams

Library files, repository files, workspace files, and chat messages can all be written by agents, so everything the API hands a browser from them is treated as untrusted. The serving policy lives in `apps/api/src/services/file-serving-policy.ts`.

**Inline previews** (`GET /api/projects/:id/library/:fileId/preview`):

- Only images, video, audio, PDFs, markdown, and HTML (served as inert `text/plain`) preview inline. Every response is `nosniff`, and no preview CSP allows script.
- `frame-ancestors` names the app origin (`https://app.BASE_DOMAIN`, from `appFrameAncestors` in `apps/api/src/lib/app-origin.ts`). Previews come from the API origin, so `'self'` or `X-Frame-Options: SAMEORIGIN` would block the app's own PDF viewer.
- A request may lower the size ceiling for itself with `maxBytes`, and never raise it: a file card states the most it will take for a picture or cover nobody asked to open, and a larger file is refused before it is read from storage (`apps/api/src/routes/library.ts`).
- Only a PDF gets the looser policy the browser's viewer needs (`object-src 'self'`, inline styles). It gets it only when its bytes start with the `%PDF-` signature; a file that merely claims to be a PDF is refused.
- The app frames PDFs without an iframe `sandbox`, because Chromium refuses to render a PDF inside any sandboxed frame. The response headers above keep that frame inert (`apps/web/src/components/library/FilePreviewModal.tsx`).
- Audio (`audio/mpeg`, `audio/mp4`, `audio/aac`, `audio/ogg`, `audio/wav`, `audio/webm`, `audio/flac` and their common aliases) previews inline under the same headers as video: a browser only decodes these types as sound.
- A browser's PDF viewer runs a PDF's own scripts in its own engine, which no response header governs. In Chromium, such a script can show an alert, but its actions that open a URL, submit a form, or fetch one made no request in testing.

**Files a person sent in a chat** (`GET /api/projects/:id/sessions/:sessionId/attachments/:uploadId`, `apps/api/src/routes/chat-attachments.ts`):

- An upload is staged under `temp-uploads/{userId}/` and expires after a day by default (`tempUploadTtlDays`). Just before the message that carries it is accepted, a copy is kept at `chat-attachments/{projectId}/{sessionId}/{uploadId}` (`keepChatAttachments`, `apps/api/src/services/chat-attachments.ts`). A copy that fails is logged and does not block the message. A copy is written once and never replaced (`CREATE_ONLY`), and copies written for a project deleted in the meantime are removed again (`dropCopiesOfDeletedProject`). The workspace is still sent the staged upload, which its uploader can replace until the upload link expires, so the kept copy and the delivered file are not pinned to one version. A copy whose message is then refused is listed by no message and is deleted with the project. The copy is stored as uploaded, like the staged file: not encrypted by SAM, unlike Library files.
- The object key is the scope. The server writes it from the project and chat that accepted the message, and the read route builds it from the project and chat it authorized (`task:read` on the project, and the chat exists in it). No identifier in a request can name a file sent in another chat or project; ids that are not plain identifiers are refused before a key is built.
- Any active project member who can read the chat (`task:read`, viewers included) can open its sent files, including a teammate's uploads in a shared chat. This is wider than the workspace: the delivered copy sits outside the repository, where the session file panels do not serve it to anyone but the chat's owner, while other members previously saw only the message and the file's path.
- Only pictures, video, audio and real PDFs are shown inline, under the inline preview headers and size ceiling above (50 MB by default, `FILE_PREVIEW_MAX_BYTES`). Markdown and HTML are never rendered from this route; like every other type they are a download, served with `Content-Disposition: attachment` and `nosniff`. A download sends the stored type, or `application/octet-stream` for a type a browser could run (`downloadResponseHeaders`).
- Kept files have no size quota of their own beyond the upload limits (by default 50 MB per file, 200 MB and 20 files per message) and do not count toward the Library storage limit. No bucket lifecycle rule covers them and there is no retention setting: they are deleted with the project (`deleteProjectChatAttachments`).

**Downloads** (`/download`) are always `Content-Disposition: attachment` with `nosniff`. The stored type is sent only when it is exactly one well-formed media type that a browser cannot execute. Anything else is served as `application/octet-stream`, whatever parameters it carries: HTML, XML and `+xml` types, JavaScript, comma-separated lists, and malformed values.

**Raw files** from the repository browser (`GET /api/projects/:id/repo/raw`) and from a chat session's workspace (`GET /api/projects/:id/sessions/:sessionId/files/raw`) carry `nosniff` and a sandboxing CSP, so any document they render is inert: no script, no fetches, no automatic navigation, and an opaque origin. Opened directly, active types (HTML, SVG and other XML, JavaScript) download instead of rendering. Images embedded with `<img>` are unaffected.

**Mermaid diagrams** in chat and in library markdown render through one pipeline (`renderMermaidSvg` in `packages/acp-client/src/mermaid.ts`):

- Mermaid is configured to draw labels as SVG text (`htmlLabels: false`). A few diagram types still emit `<foreignObject>` or HTML for some text (for example event-modeling boxes); the sanitizer below drops it, so that text is lost rather than rendered as HTML. A diagram's own directives cannot re-enable HTML labels, inject CSS (`themeCSS`, `fontFamily`), or make marker references absolute. Features that can only draw text as HTML lose that text: Venn member lists, architecture text icons, and KaTeX math.
- The SVG is sanitized to an SVG-only allowlist in which every reference stays inside the document. An `href` must be a `#fragment`, or an inline raster image on `<image>`. CSS that names a remote resource is dropped.

Mermaid lays a diagram out in the live page before it is sanitized, so a remote image named in diagram syntax can still be fetched once while the diagram renders. Markdown images (`![](…)`) are also shown as written. A platform-wide policy for remote resources in agent content, including scripts inside previewed PDFs, is tracked separately.

## Signed Webhook Triggers

A signed webhook trigger (Slack, or a service that sends an HMAC-SHA256 of its body) is reached at
a public address that names the trigger, `POST /api/webhooks/in/:triggerId`
(`handleSignedWebhook` in `apps/api/src/routes/trigger-webhooks-signed.ts`). The address is not a
credential. Trust comes from the signature:

- **The check is code, over raw bytes.** `verifyWebhookSignature` in
  `apps/api/src/services/webhook-signature.ts` holds one function per scheme and compares with
  `crypto.subtle.verify`, which is constant-time. It runs on the request body exactly as received,
  before the body is decoded or parsed. Nothing in the body is read, and nothing counts against the
  trigger's rate limit, until it passes. Slack's timestamp must be within
  `operations.webhookSignatureToleranceSeconds` (300 by default); the age is checked only after the
  MAC matches, so only a holder of the secret can learn that a request was stale.
- **The signing secret is write-only.** A project member with write access saves it through
  `PUT /api/projects/:projectId/triggers/:triggerId/webhook/signing-secret`
  (`setWebhookSigningSecret` in `apps/api/src/services/webhook-signed-store.ts`), which checks the
  project and the scheme inside the write. It is stored with AES-GCM under the credential
  encryption key. No API or MCP tool returns it, error messages for a refused value are fixed
  strings, and MCP `create_trigger` refuses a secret passed to it
  (`apps/api/src/routes/mcp/trigger-create-tool.ts`).
- **The provider's event ID is the duplicate key.** `readWebhookEventId` in
  `apps/api/src/services/webhook-trigger-payload.ts` accepts only a bounded string or number. An
  event without one starts nothing; SAM does not fall back to skipping the duplicate check.
- **A verified sender is still untrusted.** A valid signature proves which provider sent the event,
  not that its author may act for the project. The run uses the trigger's stored agent profile,
  instructions and execution user; the event content reaches the agent only as text in those
  instructions.
- **What is kept.** The call log holds an outcome, a reason code, sizes and times, never a body, a
  signature or an event ID (the ID is stored as a keyed hash). While a verified event waits for a
  free run, its rendered instructions are held on the waiting execution
  (`acceptWebhookTriggerExecution` in `apps/api/src/services/webhook-trigger-queue.ts`), and
  removed once the run's start is recorded (`settleWebhookQueueRecord`, with
  `repairWebhookQueueRecords` finishing it from the cron if that write failed, both in
  `apps/api/src/services/webhook-signed-store.ts`) or the event is dropped (`drainTriggerQueue`
  in `apps/api/src/services/trigger-queue-drain.ts`). The run's task and chat
  keep whatever the instructions copied from the event.
- **Refusals cannot flood the log.** `recordWebhookSignedNotice` keeps one row per trigger, reason
  and rate-limit window, and at most one project event for it.

The token address `POST /api/webhooks/ingest` does not serve signed triggers
(`findWebhookTriggerByToken` filters on the scheme), and the signed address does not serve token
triggers (`findSignedWebhookTrigger`).

## Secret Redaction in Logs and Diagnostics

Credential tokens are stripped before text reaches a log line or a stored diagnostic: OpenAI and Anthropic `sk-...` keys (including `sk-proj-...` and `sk-ant-...`), OpenCode `oc_sk_...` keys, GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), and SAM personal access and webhook tokens. Every API redactor takes these token shapes from one definition, `redactCredentialTokens` in `packages/worker-core/src/credential-token-redaction.ts`: structured Worker logs (`packages/worker-core/src/logger.ts`), stored VM agent error reports and debug-agent evidence (`redactSensitiveData`), comment directives delivered to agents, deployment publish and apply events, Report Issue text, and agent sign-in helper diagnostics. `Bearer ...` and `Basic ...` values are matched by each redactor's own rule, because those are also ordinary words and a log line can afford to over-redact where text shown to a user cannot. Structured Worker logs also replace any compact JWT-shaped value (`JWT_VALUE_RE` in `packages/worker-core/src/logger.ts`). Request paths that carry a credential as a path segment (`/ai/proxy/:token/...`, `/api/bootstrap/:token`, `/api/projects/invite-links/:token`) are written to request logs and stored error records with that segment replaced, matched on the path the router sees (`redactRequestPath` in `apps/api/src/lib/redact-request-path.ts`). Redaction is pattern-based and best-effort - a safety net, not a reason to paste secrets anywhere.

## Shared Chat Sessions

A chat's creator can give another project member the same controls in that one chat (see [Share a chat](/docs/guides/collaboration/#share-a-chat)). Every request that drives a chat resolves two identities (`requireSessionWriter` in `apps/api/src/services/session-access.ts`):

- The **actor** is the person acting. It is used only for attribution: the transcript sender, a comment's `sentBy`, activity events and notifications.
- The **owner** (`chat_sessions.created_by_user_id`) is used for every resource and credential lookup: workspace, node, task, agent session, agent credential and billing. A grantee's identity never selects a resource.

Enforcement points:

- Grants live in the project's ProjectData Durable Object (`chat_session_access_grants`, migrations `064-session-access-grants-and-comment-mentions` and `065-session-access-grant-expiry`). `resolveSessionAccess` in `packages/project-data/src/do/session-access-store.ts` reads them on every check; no decision is cached. A chat without a recorded owner can never be shared.
- A grant lasts the 5, 10, 30 or 60 minutes chosen when it was made (`durationMinutes`, required by the route in `apps/api/src/routes/chat-session-access.ts` and again by `createSessionAccessGrant`). Expiry is computed, never written: every check reads `revoked_at IS NULL AND expires_at > now` against the server's clock (`readActiveGrant`), so access ends at `expires_at` on every route and at prompt delivery whether or not any cleanup has run. A grant without an end time counts as expired.
- Only the owner renews an active grant, and a renewal starts a new period from now. A grant passed on ends no later than the issuer's own (`createSessionAccessGrant`), so no chain outlasts the owner's last renewal, and nobody can extend their own access.
- A ProjectData alarm section, `session_access_expiry` (`processExpiredSessionAccessGrants` in `packages/project-data/src/do/session-access-expiry.ts`), cleans up after a grant expires: it cancels the grantee's undelivered prompts (`sender_access_expired`), records `session.access_expired`, and sends `session.access.changed` to open clients. It is cleanup, not authorization; if it runs late, nothing is allowed that the check above refuses. Clients also refetch access when the soonest grant ends, which only updates what they show. An open project chat hears `session.access.changed` on its chat socket, or on the project-wide socket while the chat sleeps (`publishSessionAccessChanged` in `apps/web/src/lib/session-access-events.ts`), and a teammate's page re-reads its access each time its chat socket opens, so a change made while the page was loading is not missed (`useSessionAccessSync`). Every access read also lists the messages cancelled because their sender's access ended (`listUndeliveredSenderPrompts`), so a page that cached a message before it was cancelled still marks it **Not delivered**.
- `requireSessionWriter` also requires the grantee and the owner to both be active members with `task:write`. Nothing else is checked: the owner's share is the consent for the grantee to act through the owner's session, so the grantee needs no repository access of their own.
- The browser's chat WebSocket is read-only. It used to store a `message.send` user message for any connected member; `webSocketMessage` in `packages/project-data/src/do/index.ts` now rejects it, so every prompt passes the REST checks.
- **Who may wake an agent.** One function decides whether a person may cause a chat's agent to be prompted: `decideAgentWake` in `packages/project-data/src/do/agent-wake-policy.ts`. Send to agent (`authorizeAgentWake`, called from `apps/api/src/routes/chat-comments.ts`), typed and connector messages (`authorizeSendChat` in `apps/api/src/services/send-chat.ts`), answers to the agent's attention requests (`answerAttention` in `apps/api/src/routes/chat-attention.ts`) and the delivery fence below all ask it. Answering an ACP permission or question request is not a wake (it replies inside a turn the agent is blocked on) and checks session control only. The only mode, `trusted_project`, allows the chat's owner and anyone it is shared with. Every queued delivery records `metadata.wake` (who triggered it, the owner it runs for, their role, the mode). An attention answer goes straight to the live agent rather than through the delivery queue, so a teammate's answer records the same wake record on its `session.shared_answer` activity event instead. A comment that someone other than the owner sent or wrote reaches the agent labelled as a teammate's input, not the owner's instruction. Its quoted context is trimmed to fit the directive length limit, while its feedback is never cut: a comment whose feedback alone exceeds the limit is refused before it is sent (`apps/api/src/services/message-comment-directive.ts`).
- Durable prompt delivery checks the sender again just before it sends (`invalidSessionWriterSenderResult` in `packages/project-data/src/do/prompt-delivery-source-guards.ts`, using `senderLacksSessionAccess`), so a prompt queued before an expiry is refused even if the alarm has not run yet. Revoking a grant fails that person's undelivered prompts in the same transaction (`revokeSessionAccessGrant`).
- Forking or retrying a teammate's task bills the person who starts it, not the teammate (`inheritedCredentialAttributionForCaller` in `packages/scheduler-core/src/placement-field-resolution.ts`).
- **Files and Git panels.** The session file routes (`apps/api/src/routes/projects/files.ts`) serve a grantee the owner's workspace through `resolveSessionWorkspace` in `session-workspace-proxy.ts`, which runs `requireSessionWriter` on every request and requires the chat's owner to own the workspace linked to the chat. Each grantee request carries `confine=workdir`; the VM agent (`packages/vm-agent/internal/server/file_confinement.go`) then accepts only relative paths, resolves every symlink inside the workspace with `realpath`, and refuses anything outside the repository working tree or inside any `.git` directory, including a nested repository's, on both runtimes. The agent answers every refused path, `..` included, with `404`; the API already refuses `.` and `..` segments with `400` before the agent sees them. It answers `X-SAM-Path-Confinement: workdir`, and `requireConfinedResponse` returns nothing to a grantee without it, so an older agent fails closed. Upload stays owner-only. Every grantee read is logged (`file_proxy.shared_read`). The limit applies to the panels only: the agent itself can still read anything in the workspace (see Remaining risk). The path check and the read are separate commands, so a process inside the workspace could swap a path for a link between them; only code running in the workspace can do that, and such code can already read every file there.
- **Attachments.** A grantee's prompt can carry their own uploads, which `transferPromptAttachments` (`apps/api/src/services/prompt-attachments.ts`) reads from the grantee's R2 prefix and copies only into the shared chat's workspace. SAM also keeps a copy with the chat, which everyone who can read the chat can open (`keepChatAttachments`, `apps/api/src/services/chat-attachments.ts`). The delivery fence re-checks the sender before every file and before the send.
- **Schedules.** A `message_session` schedule needs its creator to own the target chat or hold an active grant (`requireScheduleAction` in `packages/project-data/src/do/project-event-schedules-authority.ts`), checked at creation, at fire time, at recovery and before every delivery side effect (`invalidScheduledDeliveryTarget`). Only a person creating through the API may use a grant; an agent (MCP) or SAM itself may schedule only into its user's own chats. A grantee's schedule records its grant (DO migration `066-schedule-shared-access-grant`) and fires only under that grant; revoke and expiry cancel it with the grantee's other queued prompts (`cancelUndeliveredSenderPrompts`). Standing watches outlive any grant, so they may message only a chat their creator owns, and only the creator may change a watch's action.
- Port preview, workspace page and archived-chat fork routes keep their workspace-owner checks. A port connection reaches the whole workspace container, and an open one cannot be cut off when a grant ends.

**Remaining risk.** A grantee who can prompt the agent can ask it to print anything in its environment and keep using it after their access expires or is revoked. SAM cannot prevent this while the grantee controls the agent. Expiry and revocation stop further control; they do not undo what was done, and a turn the agent already started finishes. What the agent holds:

- The owner's agent credential: an API key or Claude/Codex OAuth token (`packages/vm-agent/internal/acp/process.go`). A chat on a project credential holds the project's key instead; a chat on the SAM AI proxy holds only a placeholder.
- Git access from the workspace credential helper (`POST /api/workspaces/:id/git-token` in `apps/api/src/routes/workspaces/runtime-git-token.ts`). For GitHub it is an installation token scoped to the project repository that expires within an hour. For GitLab it is the owner's personal GitLab OAuth access token. It carries GitLab's `api` scope (requested in `apps/api/src/auth.ts`), so it reaches every GitLab project the owner can, not only this one.
- GitHub access for one `exec_with_secrets` command (`github: { access }`, `handleSecretExec` in `apps/api/src/routes/mcp/secret-exec-tools.ts`). Both this and the credential helper use `apps/api/src/services/workspace-github-token.ts`, which first checks with GitHub that the workspace's owner can still reach the repository and refuses if it cannot confirm that. Both follow the GitHub CLI policy of the profile the agent session runs, whoever created that profile, or the workspace's when the session has none. `read` also lowers every permission the App was granted to read. The token goes to the VM agent in the start request and is exact-value redacted from output. Git inside the command offers it only to `https://github.com` (`apps/api/src/services/github-job-environment.ts`); any program in the command can read it from the environment. It can be reused by later commands with the same access until it expires, within an hour. This prevents accidental exposure and stale access; it does not contain an agent that sets out to copy the token, which can also use the credential helper above.
- The workspace's SAM MCP token, which acts as the owner in this project's MCP tools (8-hour sliding window, 24-hour maximum; `apps/api/src/services/mcp-token.ts`). On a rented VM the agent holds a local address instead of the token, unless the address could not be set up (see below), and it can still call every SAM tool through that address for as long as the chat runs.

The share dialog says so, and the server requires the owner to acknowledge it (`acknowledgeSharedCredentials` on `POST /api/projects/:id/sessions/:sessionId/access/grants`).

## Messages Between Agents

Task agents in one project can message each other (`send_durable_message`, `send_message_to_subtask`) and, with live steering, add a message to another agent's running turn. Agents in a project therefore trust each other: a compromised task can try to steer a sibling. SAM limits what that can do rather than preventing it:

- A peer's text never enters the recipient's chat or prompt. Every message, whatever its class or delivery intent, is published on the pair's `agent-dm.*` channel (`sendOverAgentMessageChannel` in `apps/api/src/routes/mcp/agent-message-channel-send.ts`). The recipient gets a SAM-authored notice naming event IDs (`agentMessageWakeContent`) and reads the text with `get_event`, which marks it untrusted and names the verified sender. When the channel transport is unavailable the send is refused; there is no fallback that posts the text. This is constitution principle XV, Human Voice Is Reserved.
- Only an urgent class (`interrupt` and above) can stop the recipient's turn, and it still delivers only the notice (`urgentAgentMessageClass`). A steer can only use the `notify` and `deliver` classes (`canSteerMessageClass`).
- Other agent-written text that becomes a chat message names its author: a task description from `dispatch_task` or `retry_subtask` ends with the parent's task and chat session, or names the SAM assistant when it dispatched the task (`parentAgentAttribution`, `samAssistantAttribution` in `apps/api/src/services/agent-authorship.ts`), an agent-created scheduled message arrives as a notice naming the schedule (`agentScheduleNotice`), and `stop_subtask` sends a fixed notice without quoting the parent's reason (`stopRequestedNotice`).
- The recipient must be a task in the caller's own project, resolved from the caller's verified MCP token.

## Workspace Isolation Model

SAM's isolation boundary is the **node VM**, not the devcontainer. (On [a machine someone added themselves](#machines-people-add-themselves) it is the workspace's containers.) This is deliberate. Security reviews of SAM, whether by people or by automated scanners, should assess findings against this model.

### Nested containers are a product requirement

This section describes rented VMs. On a machine someone added, an agent can run containers too, but the repository's devcontainer settings are not applied.

Users and their agents must be able to run containers inside a workspace: `docker build`, `docker run`, Docker Compose and Testcontainers. A repository's devcontainer configuration is therefore applied as written, including settings that grant host-level authority on the node:

- `privileged`, which the Docker-in-Docker feature requires
- `mounts`, `capAdd`, `securityOpt` and `runArgs`
- `initializeCommand`, which the devcontainer CLI runs on the VM itself
- Compose-based devcontainers

The VM agent runs as root (`packages/cloud-init/src/template.ts`). It forwards the merged output of `devcontainer read-configuration --include-merged-configuration` without filtering these fields (`writeMountOverrideConfig` in `packages/vm-agent/internal/bootstrap/bootstrap.go`). SAM's own default container, used for lightweight and fallback workspaces, is privileged too (`writeDefaultDevcontainerConfigForMode` in the same file). Filtering repository settings would not harden SAM. It would break every repository that runs containers in its workspace, including SAM's own.

Instant workspaces run in Cloudflare Containers and do not use repository devcontainers, so this section is about VM workspaces.

### Workspace Docker on rented machines

An administrator can have new rented workspace machines run workspaces on a Docker daemon owned by an ordinary machine user instead of root (`vmWorkspaces.rootlessDocker`, off by default; see [the setting](/docs/guides/admin-settings/#workspace-docker-on-rented-machines)). Docker, Compose, builds, nested Docker and Testcontainers keep working, and repository devcontainer settings are still applied as written.

What it changes on such a machine:

- **Containers started through Docker run as that user.** Workspace containers, the containers they start, and privileged containers among them run inside the user's namespace. Root inside them is the Docker user on the machine, not root. The root Docker daemon is stopped and disabled (`packages/vm-agent/internal/rootlessdocker/setup.sh`, run by `setupRootlessDocker` in `packages/vm-agent/internal/provision/provision_rootless.go`).
- **The Docker user cannot reach the cloud metadata service.** A firewall rule matched on that user drops its traffic to `169.254.169.254`. A boot unit adds it before the user's session starts, the agent adds it again at start and checks it on every heartbeat (`EnsureMetadataBlock` and `Report` in `packages/vm-agent/internal/rootlessdocker/host.go`). If the rule cannot be added or checked, the machine reports the problem and the control plane places no workspace on it (`nodeDockerModeRefusal` in `apps/api/src/services/node-docker-mode.ts`).
- **The agent reaches containers inside the daemon's network namespace.** Port forwarding, port previews, the `expose_port` check and the Git credential listener for containers work there (`packages/vm-agent/internal/netns`, `packages/vm-agent/internal/server/workspace_network.go`). The agent checks that the namespace belongs to the Docker user's daemon before it enters it (`NetworkNamespace` in `packages/vm-agent/internal/rootlessdocker/network_linux.go`).

What it does not change yet:

- **The devcontainer tooling still runs as root on the machine.** A repository's `initializeCommand` runs there as root, and files a devcontainer build or Compose file names on the machine are read with root's permissions. Moving this tooling to the Docker user is the next step of this work; until then, a repository that is opened in a workspace can still reach root on its machine.
- **Workspaces on one machine share the Docker user.** Each can see and manage the others' containers through the daemon, as with the root daemon. The machine is still one user's, so the boundary in [One node belongs to one user](#one-node-belongs-to-one-user) is unchanged.
- **Existing machines keep the root daemon.** The choice is recorded on each machine when it is created (`nodes.docker_mode`).

### One node belongs to one user

- Every node has a required owner (`nodes.user_id` in `packages/worker-core/src/schema.ts`).
- The task runner reuses only the requesting user's own running or warm nodes (`apps/api/src/durable-objects/task-runner/node-selection.ts`). Creating a workspace on a specific node requires owning that node (`getOwnedNode` in `apps/api/src/routes/workspaces/_helpers.ts`).
- SAM is self-hosted. A person or an organization runs each installation, and nodes live in a cloud account that belongs to the user, the project or the installation operator (see the Cloud Credential Model above), or are a machine the user added. SAM does not mix unrelated customers on shared hosts.
- Nodes hold no cloud-account credentials. The provider API token stays in the control plane, GCP VMs are created without a service account (`packages/providers/src/gcp.ts`), and cloud-init blocks containers from reaching the cloud metadata endpoint (`packages/cloud-init/src/template.ts`).
- SAM no longer has anonymous trials. The former hosted-trial product ran every visitor under one shared system account and could reuse a node across visitors; it was removed in November 2026. Its public `/api/trial/*` endpoints answer `410 Gone` without touching any data (`apps/api/src/routes/trial.ts`), and nothing creates or reuses nodes for the system account any more.
- **Exception: Operations debugger tools.** When a superadmin turns them on (**Admin → Settings**, `operations.debuggerTools`), agents in the designated Operations project can read every user's nodes, workspaces, sessions and errors, read raw node logs, and capture raw, unredacted node debug packages. Every debugger tool that returns installation data passes `requireOperationsAccess` (`apps/api/src/services/operations-access.ts`), which checks four things each time: the switch is not `off`, the token belongs to the Operations project, the token is task-scoped, and that task's owner is a current superadmin, and every such call is recorded in `operations_audit_log`. The exception is `ops_get_access_status`, which returns only the caller's own mode, capability flags and denial reasons, uses the non-throwing status check, and records only task-scoped calls made inside the Operations project. Debug packages stay in the Operations project library, where only superadmins (in the app) and tokens passing the same check (over MCP) can list or download them, and the daily purge deletes them after `operations.debugPackageRetentionDays` (default 7), in deadline-bounded batches. The VM agent authorizes these reads by the node in the signed management token, not by the user it was signed for, so this control-plane check is the whole boundary: node-management tokens for non-destructive node routes are authorized by the control plane alone. See [Operations debugger tools](/docs/guides/admin-settings/#operations-debugger-tools).

Codex sessions trust the repository's `.codex/` folder the same way: the Codex adapter marks the session's working directory as a trusted project, and SAM skips Codex's per-hook review (`bypass_hook_trust` in `buildCodexACPManagedConfigEnv`, `packages/vm-agent/internal/acp/session_host_agent_config.go`). The repository's hooks run at session start and around tool calls, with the credentials of the person running the session, even when another project member or repository contributor wrote them. SAM's sandbox, approval and model settings outrank the repository's Codex settings, and Codex drops provider and base-URL keys from project config.

Escaping a devcontainer reaches only the user's own VM, whether the escape comes from repository configuration, user code or an agent. On that VM it can reach the user's other workspaces on the node and the credentials the node holds for them. Opening a repository in SAM trusts its devcontainer the same way opening it in VS Code Dev Containers or GitHub Codespaces does. That repository's code already runs with the user's credentials inside the workspace.

### Stored devcontainer images

A node keeps built devcontainer images in the installation's R2 bucket through presigned links
(`apps/api/src/routes/devcontainer-cache-callback.ts`). Nodes hold no registry or storage credential.

- **One object per link.** The Worker derives the object key from the workspace's own row: project,
  owner, repository, devcontainer configuration and CPU type (`devcontainerCacheKey` in
  `apps/api/src/services/devcontainer-cache.ts`). A request cannot name a key, so a link reaches one
  project's image for one person and nothing else. An upload link is signed for one exact size. A link
  that was already issued keeps working until it expires (`devcontainerCache.urlMinutes`, 15 minutes
  unless changed), even if the workspace stops or its owner leaves the project in the meantime.
- **SAM's own VMs only.** The route accepts the callback token of a VM SAM created, for a live workspace on
  that VM whose owner may still work on the project. It refuses machines people added themselves and
  Instant containers. A workspace's own token is refused too, because processes inside the devcontainer
  can read it.
- **Checked before use.** The VM agent accepts only the files `docker save` writes and checks every blob
  against its digest and the archive's size before the build sees it (`packages/vm-agent/internal/cache/archive.go`).
- **Links are never logged.** Transfer errors drop the URL (`transferError` in
  `packages/vm-agent/internal/cache/client.go`).
- **Nothing is shared between people.** A digest shows that an image arrived intact, not who built it. Code
  on the VM itself, which includes a repository's `initializeCommand`, can read the VM's token. With it,
  that code can read or replace the stored images of the same person's projects that have a live workspace
  on that VM. A replaced image is what that person's next workspace for that project starts from, on any
  branch. It cannot reach another person's images. If you open a branch you do not trust, open it in a
  project of its own on its own machine.

### Where security review should focus

- **Control-plane authorization.** Node and workspace callback tokens are each scoped to one node or one workspace, and the Worker checks them (see Callback Tokens above).
- **Placement.** Nothing may place one user's workspace on another user's node.
- **Credential scoping.** A node must never receive another user's credentials or installation-wide secrets.
- **App deployments.** Deployment nodes run internet-facing apps unattended and can host several environments belonging to the same user. Their Compose subset denies host-authority fields such as `privileged`, `network_mode` and `use_api_socket` (`DENIED_SERVICE_FIELDS` in `packages/shared/src/compose-parser/constants.ts`).

Ways to run nested containers without `privileged`, such as a user-namespaced container runtime, are welcome improvements, provided Docker, Compose and Testcontainers keep working inside workspaces. A Docker daemon owned by an ordinary machine user is one, available on rented machines behind `vmWorkspaces.rootlessDocker` ([Workspace Docker on rented machines](#workspace-docker-on-rented-machines)).

## Application Build Executor

Cloudflare application builds run arbitrary Dockerfile `RUN` code as root inside Docker-in-Docker with host build networking. Builds have unrestricted internet access, like VM workspaces; package repositories and presigned R2 transfers are reached directly without an outbound proxy, host allowlist or HTTPS interception CA. This is the deployment-build egress decision approved on November 15, 2026. Network access is not a security boundary for build code.

Each publish job gets its own microVM, identified by `publishJobId`, with no reuse across jobs or projects. SAM delivers no platform cloud credentials, signing keys, workspace callback token, or runtime deployment secret values to that guest. The Go supervisor holds the job callback token in memory; it is not placed in process arguments, environment variables or files. Arbitrary root code shares the guest with that supervisor, so assume it can obtain and use the authority of that one job. It can also use the job's short-lived presigned object URLs. It has no authority over other jobs, projects, credential endpoints or Worker bindings.

The enforcing paths are:

- `apps/api/src/durable-objects/compose-builder-container.ts` enables direct internet access, passes only nonsecret timing budgets through the environment, checks the builder version, and sends a single launch payload through the SDK's private container transport. It never calls the guest control port after launch acceptance, because root build code could bind that port later. Its persisted deadline alarm destroys the microVM before recording the timeout in D1 and retries failed destruction.
- `packages/vm-agent/cmd/sam-builder/main.go` closes the bootstrap HTTP listener before starting the build. `packages/vm-agent/internal/builder/` keeps the callback token in supervisor memory, verifies context size and SHA-256 before extraction, and rejects HTTP redirects for authenticated control-plane and presigned transfers.
- `apps/api/src/services/jwt-verify.ts` (`verifyPublishJobClaims`) verifies the publish-job token's signature, issuer, audience, expiration and claims. `apps/api/src/services/publish-job-token.ts` binds it to the current nonterminal job row, project, environment, profile, executor and attempt on every authorized callback. Completion, cancellation or an attempt change revokes callback authority immediately. Generic workspace/node callback sinks reject this scope.
- The existing publish callback routes fence artifact keys, event updates and release submission to that job and attempt. Presigned URLs carry only the specific context download or image upload authority until their expiry; a terminal job cannot obtain new URLs, but an already-issued URL remains usable until it expires.

The build microVM is the isolation boundary. Root execution and open egress are intentional capabilities; the restrictions protect control-plane and cross-project authority while allowing ordinary Docker builds. Deployment target nodes retain their separate restricted Compose policy described above.

## Security Best Practices

- **Rotate keys quarterly** — regenerate JWT and encryption keys
- **Minimal GitHub App permissions** — Contents (read/write), plus read-only Metadata, Email addresses, Pull requests, Checks, Actions, and Issues, which is what the self-hosting setup wizard requests. Grant Pull requests (read/write) only if agents should open pull requests (see [Let agents open pull requests](/docs/guides/self-hosting/#let-agents-open-pull-requests))
- **HTTPS everywhere** — all traffic encrypted via Cloudflare
- **Session isolation** — each workspace JWT is scoped to a specific workspace ID
- **Per-user credential isolation** — each user's cloud/agent secrets are encrypted with a per-credential IV and are never shared between users

:::caution
Rotating the credential-encryption key will make existing encrypted credentials unreadable. Users will need to reconnect cloud credentials—including any GCP service-account JSON—and re-enter agent API keys after key rotation.
:::
