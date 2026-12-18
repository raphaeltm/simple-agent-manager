---
title: Two-factor authentication
description: Protect your SAM account with an authenticator app or a passkey, keep recovery codes, and know what an administrator can reset.
---

Two-factor authentication adds a second check after you sign in with GitHub, Google, GitLab or an
emailed code. Once it is on, SAM also asks for one of:

- a six-digit code from an **authenticator app** (1Password, Google Authenticator, Authy and
  similar),
- a **passkey**: your fingerprint, face, device PIN or a security key,
- a single-use **recovery code**, if you have lost the other two.

It is optional and off by default. Turning it on changes only your own account.

## Turn it on

1. Open **Settings → Security**.
2. Choose one or both:
   - **Authenticator app → Set up.** Scan the QR code with the app (on a phone, tap the code to
     open the app directly), or type the key shown under **Can't scan?**. Enter the six-digit code
     the app shows and choose **Turn on**.
   - **Passkeys → Add a passkey.** Give it a name you will recognise, then follow your browser's
     prompt.
3. SAM shows **ten recovery codes** the first time you add a second factor. Copy or download
   them and keep them somewhere safe, away from your phone. They are not shown again.

The browser session you used stays signed in. Every other session of yours, on other browsers
and devices, is asked for the second factor the next time it is used.

## Signing in

After your usual sign-in, SAM shows **Two-factor verification**. Use your passkey, type the code
from your authenticator app, or choose **Lost your device? Use a recovery code**. Until you
verify, the session can do nothing else; **Sign out** is always available.

Each authenticator code works once. Ten wrong codes in a row, across all your sessions, lock
verification for your account for 15 minutes. An administrator can change both numbers
(`security.twoFactorMaxFailedAttempts`, `security.twoFactorLockoutSeconds` in
[Admin settings](/docs/guides/admin-settings/)).

## Changes that ask again

Some changes ask you to **Confirm it's you** with a fresh second factor, even when you are
already signed in: adding or removing an authenticator app or passkey, generating new recovery
codes, and an administrator resetting someone's two-factor. A check counts as fresh for 10
minutes (`security.twoFactorStepUpMaxAgeSeconds`). More sensitive settings will use the same check
in future releases.

## Managing your methods

In **Settings → Security** you can:

- remove the authenticator app or a passkey,
- add more passkeys (one per device is a good habit),
- see how many recovery codes are left, and **Generate new codes** (the old ones stop working).

Removing your last method turns two-factor off and deletes your recovery codes.

## The CLI and personal access tokens

Signing in to the CLI from the browser (`sam auth login`) and signing in with a personal access token
keep working with two-factor on: the browser approval and the token were created from a session
that had already passed the second factor. Those sessions never count as a fresh check, so
changes that ask again must be made in the browser. Sessions the CLI held before you turned
two-factor on must sign in again.

To keep a token from being a way around two-factor, revoke tokens you no longer use in
**Settings → Access**.

## Locked out

If you have lost your authenticator app, every passkey and every recovery code, ask a superadmin
of your installation. In **Admin → Users**, accounts with two-factor show a **2FA** badge and a
**Reset 2FA** button. A reset removes every method and recovery code for that account, so the
person can sign in with their usual provider and set two-factor up again. The superadmin is asked
for their own fresh second factor first, if they have one. Confirm who is asking before you reset
an account: a reset hands it to whoever controls its first sign-in method.

## For administrators

- Passkeys are bound to the installation's `BASE_DOMAIN` and are created and used from
  `https://app.<BASE_DOMAIN>`. Changing `BASE_DOMAIN` invalidates every registered passkey;
  authenticator apps and recovery codes keep working.
- Authenticator secrets are stored encrypted with the installation's credential key and are
  re-encrypted by a self-hosted key rotation. Recovery codes are stored only as keyed hashes.
- Agent sign-in to a test instance ([Let agents sign in](/docs/guides/agent-sign-in/)) passes the
  sign-in check for accounts with two-factor, because the operator configured that trust; it never
  counts as a fresh check.
