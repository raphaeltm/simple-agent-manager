# Preserve sign-in trust on fresh staging installations

## Reproduction and impact

Install a new SAM through the installer, enable the installation service's staging mode, and
configure application workload sign-in trust on its API Worker. An agent's subsequent service
deploy runs `configure-secrets.sh` without `AGENT_SIGN_IN_TRUST` or its keep-when-unset flag.
The secret is therefore removed and later workload sign-in is disabled.

## Cause

`scripts/deploy/installer-engine.ts` sets `AGENT_SIGN_IN_TRUST_KEEP_WHEN_UNSET` only for an
adoption. `apps/installer/src/service/jobs.ts:requestJob` correctly passes staging mode for a
fresh installation, but secret configuration ignores it. Existing tests assert the normal fresh
installation's unset flag and omit the fresh staging-mode combination.

## Fix and proof

- [x] Include the small staging-mode preservation fix in the third-staging support PR.
- [x] Drive the real engine with fresh staging mode and assert the emitted secret configuration.
- [x] Prove the regression fails without the fix and retain normal-install/adoption controls.
- [ ] Verify owner-set trust survives a real queued staging deployment after the owner sets it.

No secret readback, copying or new trust configuration is needed. A missing secret remains absent.
