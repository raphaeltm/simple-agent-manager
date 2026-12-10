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

- [ ] Trust setting: Valibot strict schema (issuer, allowedSources[{projectId, userId?, agentProfileId?}], limits),
      stored in coordinator storage, edited only by the owner on the service page (`/agent-trust`), audience =
      the service origin; absent/empty/malformed = off; agent routes 404 when off
- [ ] WebCrypto WIF verifier with bounded JWKS cache, timeout, cooldown, no redirects; same claim checks as API
- [ ] Rate limits per IP (pre-verification) and per verified principal, stored in DO storage, bounded
- [ ] `POST /api/agent/push-token` (TTL env `AGENT_PUSH_TOKEN_SECONDS`, default 1800)
- [ ] `POST /api/agent/deploy {commit}`: 40-hex, present in internal repo, main integrity, forward-only + protocol,
      installed installation only (never a takeover/first install), 409 with running job id
- [ ] `GET /api/agent/jobs/{id}`: status, phase, start/end, failure, last N redacted log lines; builder records finishedAt
- [ ] `POST /api/agent/sync`
- [ ] Internal main integrity check before agent deploys; record + show rewritten main; sync repairs it
- [ ] Sync supervisor: repair a rewritten main (force back to GitHub's line from the merge base)
- [ ] Audit log in coordinator storage (bounded), unverified refusals as a counter; shown on page
- [ ] Page: trust setting form, audience, last N agent calls
- [ ] Tests: forged/expired/wrong-aud/wrong-iss refused; disallowed project refused + allowed control; trust not
      changeable via agent API; no token/secret in responses/logs/audit; rewritten main refuses build; rate limits
- [ ] Docs: installer guide section (trust JSON, curl example, `refs/heads/agent/...` convention), env vars
- [ ] Staging smoke: Artifacts head read; agent API smoke with real production WIF token against throwaway service

## Acceptance criteria

- [ ] Owner can set/clear the trust on the page; no agent route can change it
- [ ] Only tokens from the configured issuer, for this audience, from an allowed project/user, are accepted
- [ ] An agent can get a push token, deploy a commit present in the internal repo, follow its status, and sync
- [ ] Every verified agent call is in the bounded audit log, without tokens
- [ ] A rewritten internal main refuses agent deploys, shows on the page and is repaired by the next sync
- [ ] `pnpm --filter @simple-agent-manager/installer typecheck lint test build` pass; installer staging deploy + smoke pass

## References

- apps/installer/src/service/, apps/api/src/services/agent-sign-in/, apps/www/src/content/docs/docs/guides/installer.mdx
