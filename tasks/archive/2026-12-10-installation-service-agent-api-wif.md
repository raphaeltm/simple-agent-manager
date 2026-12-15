# Installation service: agent API through workload identity (piece 3)

## Problem

Agents should deploy staging installations through their installation services, not GitHub
Actions. Piece 3 of the approved plan (design `/engineering/deployments/design-staging-deploys-via-installation-service.md`,
section 3; idea 01M98WWPM916ASM0TM1J09TFS8): an owner-only trust setting, a workload-identity (WIF)
verifier inside the service, an agent JSON API (push token, deploy, job status, sync) and an audit log.
The service stays thin (knowledge DeploymentArchitecture): no deployment checks in it.

## Research findings

- Service code: `apps/installer/src/service/` (bundled by `scripts/build-service.mjs`, tests run against
  both source and bundle via `tests/service-under-test.ts`). One coordinator DO (`coordinator.ts`) serialises
  every request through `this.queue`, so DO storage read-modify-write is atomic there.
- Owner routes pass `refuseRequest` (route list + Origin check) and the owner cookie; agent routes need a
  separate bearer-token path that never accepts the cookie and never reaches owner routes.
- Reference verifier: `apps/api/src/services/agent-sign-in/{config,verify}.ts` (jose + valibot). Claim checks:
  RS256 only, kid required, iss exact, aud exact, exp/iat with clock tolerance, max age 600 s
  (`MAX_WORKLOAD_IDENTITY_TOKEN_TTL_SECONDS`), exp-iat <= 600, required sub/jti/type=workload-identity/
  project_id/user_id. JWKS at `${issuer}/.well-known/jwks.json`, bounded cache 30-3600 s, timeout,
  30 s cooldown for unknown kid, no redirects. Port with WebCrypto (no jose in the service bundle).
- Deploy path: `jobs.ts` `startJob` builds the builder job config; `checkSource` + `verifySource` keep the
  forward-only + protocol policy (GitHub compare). Agent deploy reuses both.
- Job view: builder's `publicJob` has no end time; failure tail (40 lines, redacted by the supervisor) is the
  page's "Technical details".
- Sync: `sync-supervisor.ts` refuses a non-fast-forward (`not-fast-forward`) and leaves main as is. Needed:
  repair (force main back to GitHub's line) and a pre-deploy check that internal main is an ancestor of
  GitHub main (Artifacts `log?ref=main&limit=1` head + GitHub compare).
- Push tokens: `mintRepoToken(access, 'write', ttl)`; Artifacts tokens are repo-wide, not branch-scoped.
- Rate limits in agent sign-in: per IP before verification, per principal after.

## Implementation checklist

- [x] Trust setting: Valibot strict schema (issuer, allowedSources[{projectId, userId?, agentProfileId?}], limits),
      stored in coordinator storage, edited only by the owner on the service page (`/agent-trust`), audience =
      the service origin; absent/empty/malformed = off; agent routes 404 when off
- [x] WebCrypto WIF verifier with bounded JWKS cache, timeout, cooldown, no redirects; same claim checks as API
- [x] Rate limits per IP (pre-verification) and per verified principal, stored in DO storage, bounded
- [x] `POST /api/agent/push-token` (TTL env `AGENT_PUSH_TOKEN_SECONDS`, default 1800)
- [x] `POST /api/agent/deploy {commit}`: 40-hex, present in internal repo, main integrity, forward-only + protocol,
      installed installation only (never a takeover/first install), 409 with running job id
- [x] `GET /api/agent/jobs/{id}`: status, phase, start/end, failure, last N redacted log lines; builder records finishedAt
- [x] `POST /api/agent/sync`
- [x] Internal main integrity check before agent deploys; record + show rewritten main; sync repairs it
- [x] Sync supervisor: repair a rewritten main (force back to GitHub's line from the merge base)
- [x] Audit log in coordinator storage (bounded), unverified refusals as a counter; shown on page
- [x] Page: trust setting form, audience, last N agent calls
- [x] Tests: forged/expired/wrong-aud/wrong-iss refused; disallowed project refused + allowed control; trust not
      changeable via agent API; no token/secret in responses/logs/audit; rewritten main refuses build; rate limits
- [x] Docs: installer guide section (trust JSON, curl example, `refs/heads/agent/...` convention), env vars
- [x] Staging smoke: Artifacts head read; agent API smoke with real production WIF token against throwaway service

## Acceptance criteria

- [x] Owner can set/clear the trust on the page; no agent route can change it
- [x] Only tokens from the configured issuer, for this audience, from an allowed project/user, are accepted
- [x] An agent can get a push token, deploy a commit present in the internal repo, follow its status, and sync
- [x] Every verified agent call is in the bounded audit log, without tokens
- [x] A rewritten internal main refuses agent deploys, shows on the page and is repaired by the next sync
- [x] `pnpm --filter @simple-agent-manager/installer typecheck lint test build` pass (done); installer staging deploy + smoke pass (pending)

## References

- apps/installer/src/service/, apps/api/src/services/agent-sign-in/, apps/www/src/content/docs/docs/guides/installer.mdx

## Implementation notes

- Main is push-protected, so this task file lives on the feature branch (PR #3108).
- Live smoke with a real production WIF token (`apps/installer/scripts/agent-api-smoke.ts`, throwaway
  `sam-agent-smoke-62b80a0f` on the staging account, deleted afterwards): 404 before trust, 403 untrusted
  project, verified+trusted reaches 409 NOT_CONFIGURED, tampered signature 401, missing token 401. Real
  token claims: iss `https://api.simple-agent-manager.org/oidc`, 300 s lifetime, no nbf/agent_profile_id.
- Installer staging browser audit caught a bug: the "Trust setting" disclosure opened by default froze
  the page's auto-refresh (client-script pauses on an open details with a form). Fixed: always closed.
- Security review HIGH: GitHub compare accepts fork-network commits, so agent deploys now also require
  the commit to be on GitHub main (`onUpstreamMain`). MEDIUMs fixed: JWKS failure backoff, smaller
  rate-limit/audit values and fail-closed storage errors, untrusted-source calls counted not audited,
  unrelated-history main replaced by one forced push.
- Known limits (by design for this piece): job log lines exist only for a stopped job (builder keeps the
  failure tail); agent deploys need commits on GitHub main until staging mode (piece 4).

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3108 merged on 2026-12-10 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 1 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3108's description and comments, not re-run here.

The installer staging criterion is ticked from #3108's evidence: `deploy-installer.yml` run 48636105932 on 8a71fc1a2 (deploy, staging smoke, browser audit) and the live agent API smoke with a real production WIF token.
