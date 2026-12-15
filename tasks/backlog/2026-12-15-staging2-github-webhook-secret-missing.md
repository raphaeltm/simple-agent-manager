# staging2 has no GitHub webhook secret

## Problem

On staging2 (`api.sammy2.party`), any POST to `/api/github/webhook` that carries an
`x-hub-signature-256` header returns 500 `GitHub webhook secret is not configured`
(`apps/api/src/routes/github-webhook.ts`, secret check after the signature-presence check).
Staging2 therefore cannot take in GitHub webhooks, and webhook changes cannot be verified there.
Primary staging returns the expected 401 for the same probe.

## Context

Found 2026-12-15 while verifying PR #3143 on staging2. Installation secrets are set by a person
(policy 795e72a6), so this needs Raphaël to configure the Worker secret and, if wanted, a GitHub
App webhook pointing at staging2.

## Acceptance Criteria

- [ ] Decide whether staging2 should receive GitHub webhooks
- [ ] If yes: webhook secret configured by hand; a bad-signature probe returns 401 and a signed delivery returns 200
- [ ] If no: the route returns a designed status (not a 500 error row) when the secret is intentionally absent
