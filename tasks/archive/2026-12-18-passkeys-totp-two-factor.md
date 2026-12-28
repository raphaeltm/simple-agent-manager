# Passkeys and TOTP two-factor authentication

> **Archived 2026-12-28 (weekly reconciliation):** shipped in #3173 (`2ed5adbde40c`, merged
> 2026-12-22, `main` CI green). The "do not ship" constraint below describes the start of
> the work, not the outcome.

SAM task: `01MA5GWHCPRY4G78RKQDA2HYZ2`. Branch: `sam/wanna-add-passkeys-totp-a2hyz2`.

## Constraint

Raphaël (mid-task): do not ship. Keep the PR a draft, verify locally with good UX, and send screenshots of the flow (and a short video) to his inbox. No staging deploy, no merge.

## Problem

Raphaël: "I wanna add passkeys and totp so the user can 2fa. Later on we'll choose surfaces where
we require additional 2fa. Login for sure, but maybe also when changing certain settings."

Users can sign in only with one factor today (GitHub / Google / GitLab OAuth, or an emailed code).
Ship: users can enroll an authenticator app (TOTP) and/or passkeys as a second factor, with
recovery codes; sign-in requires the second factor once enrolled; and a reusable "step-up"
primitive (recent second factor within N seconds) that future surfaces can require.

## Research findings

- Auth is BetterAuth 1.7.14 (`apps/api/src/auth.ts`), no passwords. Primary sign-ins: social OAuth
  (`/callback/:provider`), email OTP (`services/email-sign-in.ts`), plus SAM-created sessions via
  `createSessionCookieForUser` (`services/session-factory.ts`) for token-login (PAT exchange,
  `routes/api-tokens.ts`), CLI device flow (`routes/device-flow.ts`) and agent sign-in
  (`routes/agent-sign-in.ts`, deploy-time trust only).
- BetterAuth's `twoFactor` plugin only intercepts `/sign-in/email|username|phone-number`
  (password sign-ins). It would not challenge OAuth or email-code sign-ins, which are SAM's only
  interactive sign-ins. Passkeys are a separate package (`@better-auth/passkey`) whose
  verify-authentication endpoint creates a NEW session rather than verifying the current one.
  Decision: own small second-factor layer; reuse `@better-auth/utils/otp` (already in the
  lockfile) for HOTP/TOTP math and `@simplewebauthn/server|browser` for WebAuthn ceremonies.
- Every authorization read disables BetterAuth's cookie cache, so a session-row flag is read fresh
  on every request with zero extra queries if exposed as a BetterAuth `additionalFields` entry.
  Session readers that must enforce the pending state: `requireAuth`/`optionalAuth`
  (`middleware/auth.ts`), `/api/auth/me` and the BetterAuth catch-all gate (`routes/auth.ts`),
  `getAuthenticatedUser` (device approval), `routes/workspace-subdomain-proxy.ts`,
  `routes/account-linking.ts`.
- The BetterAuth catch-all already refuses agent sign-in sessions on every endpoint except
  get-session/sign-out (`isAgentSessionChangingAccount`); the same single session read can also
  refuse sessions pending a second factor (no extra I/O).
- Runtime tunables go in the admin settings registry (policy 9017df94), not `[vars]`.
- Admin operations need a phone-usable admin UI control (policy 2b97aefc): superadmin "Reset
  two-factor" for a locked-out user.
- `auth.ts` is 497 lines: new auth code goes in its own module (rule 18).
- D1 migration next number: 0273. Only ADD COLUMN / CREATE TABLE (rule 31).

## Design

- `users.two_factor_enabled` (bool, default 0) — BetterAuth user additional field, `input:false`.
- `sessions.two_factor_verified_at` (ms) + `sessions.two_factor_method`
  (`totp|passkey|recovery_code|credential`) — BetterAuth session additional fields, `input:false`.
- A session is **pending** when the user has 2FA enabled and `two_factor_verified_at` is null.
  Pending sessions may only: read the session, sign out, and call the challenge endpoints.
  Everything else answers 403 `SECOND_FACTOR_REQUIRED`.
- Sessions SAM creates from a credential the user already minted under a verified session
  (token-login PAT exchange, CLI device flow, operator-configured agent sign-in) are created with
  method `credential` — they satisfy the login gate but never satisfy step-up.
- Step-up: `requireRecentSecondFactor()` passes when the user has no 2FA, or the session was
  verified by a real factor within `security.twoFactorStepUpMaxAgeSeconds`; otherwise 403
  `SECOND_FACTOR_STEP_UP_REQUIRED`. First consumer: 2FA management itself (removing/adding factors,
  regenerating recovery codes once 2FA is on).
- Tables: `user_totp_factors` (encrypted secret, confirmed_at, last_used_step), `user_passkeys`,
  `user_recovery_codes` (HMAC hashes, single use), `user_two_factor_attempts` (atomic failed-attempt
  lockout per user). All `ON DELETE CASCADE` from users.
- WebAuthn RP ID = `app.${BASE_DOMAIN}`, expected origin `https://app.${BASE_DOMAIN}`; challenges stored
  in BetterAuth's `verifications` table bound to the session id (strongly consistent D1, not KV).
- TOTP: 6 digits, 30 s, ±1 step window, replay refused via `last_used_step` compare-and-set.

## Implementation checklist

- [x] Migration 0273 + drizzle schema (worker-core) for columns and tables
- [x] BetterAuth additional fields (user `twoFactorEnabled`, session verified_at/method)
- [x] `services/two-factor/` module: state predicates, TOTP, recovery codes, passkeys, attempts, settings
- [x] Admin settings: step-up max age, max failed attempts, lockout seconds
- [x] Enforcement: requireAuth/optionalAuth, /me, BetterAuth catch-all gate, device approval,
      workspace subdomain proxy, account-linking route
- [x] `credential` method for token-login, device flow, agent sign-in sessions
- [x] Routes `/api/two-factor/*`: challenge info, verify (totp, recovery code, passkey), status,
      TOTP setup/confirm/remove, passkey register/remove, recovery code regenerate
- [x] `requireRecentSecondFactor()` step-up middleware, used by 2FA management
- [x] Superadmin reset route + Admin → Users control
- [x] Web: challenge screen when session pending (AuthProvider), Settings → Security page
      (authenticator app with QR, passkeys, recovery codes), reusable step-up dialog
- [x] Tests: TOTP vectors/replay, recovery codes single use, lockout, enforcement on every reader,
      step-up, vertical slice (sign in → pending → verify → access), web behavioral tests
- [x] Docs: public docs page on two-factor auth; security architecture doc
- [x] Playwright visual audit (mobile + desktop) of challenge screen and Security settings

## Implementation notes

- BetterAuth's `twoFactor` plugin rejected: only password sign-in paths; see Research.
- Test harness rejects `?N` numbered SQL params and omits declared indexes; statements use plain `?` and the vertical slice creates the two-factor indexes.
- Guards proven discriminating (each deletion reddens its own test): requireAuth gate, BetterAuth catch-all gate, TOTP replay CAS, recovery single-use, credential marker, web AuthProvider gate.

## Acceptance criteria

- [x] A user can enroll TOTP (QR + manual secret), confirm with a code, and receives recovery codes
- [x] A user can register and remove passkeys
- [x] After enrolling, a new sign-in (OAuth or email code) cannot reach any API until the second
      factor is verified with TOTP, passkey, or a recovery code
- [x] A pending session cannot use BetterAuth account endpoints (link, list sessions, etc.)
- [x] Recovery codes work once; TOTP codes cannot be replayed; repeated failures lock out
- [x] Removing the last factor turns 2FA off; managing factors requires a recent second factor
- [x] Superadmin can reset a user's 2FA from Admin → Users
- [x] Users without 2FA see no change in sign-in
