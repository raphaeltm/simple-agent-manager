---
title: Two-factor authentication
description: Protect your SAM account with an authenticator app or a passkey, keep recovery codes, and know what an administrator can reset.
---

Two-factor authentication adds a second check after you sign in with GitHub, Google, GitLab or an
emailed code. Once it is on, SAM also asks for one of:

- a six-digit code from an **authenticator app** (1Password, Google Authenticator, Authy and
  similar),
- a **passkey** on your phone, computer or security key. Your device may ask for your
  fingerprint, face or PIN; SAM asks for it where the device supports it but does not require it,
  because the passkey is already the second factor,
- a single-use **recovery code**, if you have lost the other two.

It is optional and off by default. Turning it on changes only your own account.

## Turn it on

1. Open **Settings → Security**.
2. Choose one or both:
   - **Authenticator app → Set up.** Scan the QR code with the app (on a phone, tap the code to
     open the app directly), or type the key shown under **Can’t scan? Enter this key**. Enter
     the six-digit code the app shows and choose **Turn on**. Finish within 10 minutes, or start
     again.
   - **Passkeys → Add a passkey.** Give it a name you will recognise, then follow your browser’s
     prompt.
3. SAM shows **ten recovery codes** the first time you add a second factor. Copy or download
   them and keep them somewhere safe, away from your phone. They are not shown again, and the
   dialog closes only when you choose **I saved them**.

![Settings → Security with two-factor on: an authenticator app with Remove, two passkeys named My phone and Work laptop with Add a passkey, and Recovery codes showing 10 unused with Generate new codes.](/images/docs/security-settings.png)

The browser session you used stays signed in. Other browser sessions of yours are asked for the
second factor the next time they are used. SAM emails you about every change to your second
factors. The email is sent once: if it cannot be delivered it is not retried, and the change still
applies, so also check **Settings → Security** when something looks wrong.

## Signing in

After your usual sign-in, SAM shows **Two-factor verification**. Use your passkey, type the code
from your authenticator app, or choose **Lost your device? Use a recovery code**. Until you
verify, the session can do nothing else; **Sign out** is always available.

![The Two-factor verification page after signing in: "Confirm it's you to finish signing in as dana@example.com", a Use a passkey button, a field for the authenticator code with Verify, "Lost your device? Use a recovery code", and Sign out.](/images/docs/two-factor-challenge.png)

Each authenticator code works once. Ten wrong codes or recovery codes in a row, across all your
sessions, lock code verification for your account for 15 minutes. A passkey still works while
codes are locked. An administrator can change both numbers (`security.twoFactorMaxFailedAttempts`,
`security.twoFactorLockoutSeconds` in [Admin settings](/docs/guides/admin-settings/)).

## Changes that ask again

Some changes ask you to **Confirm it’s you** with a fresh second factor, even when you are
already signed in: adding or removing an authenticator app or passkey, generating new recovery
codes, and an administrator resetting someone’s two-factor. A check counts as fresh for 10
minutes (`security.twoFactorStepUpMaxAgeSeconds`). More sensitive settings will use the same check
in future releases.

[Updating Docker on your own machine](/docs/guides/own-machines/#update-your-tools), or turning it on or off on your Mac, is stricter. It needs
two-factor to be on, asks every time, and by default does not work for 24 hours after your methods or
recovery codes changed. You can also [lock the machine](/docs/guides/own-machines/#lock-updates-with-a-passkey-that-the-machine-checks)
with a passkey of its own.

## Managing your methods

In **Settings → Security** you can:

- remove the authenticator app or a passkey,
- add more passkeys (one per device is a good habit),
- see how many recovery codes are left, and **Generate new codes** (the old ones stop working).

Removing your last method turns two-factor off, deletes your recovery codes, and signs out any
session that was still waiting for a second factor.

## The CLI, personal access tokens and agent sign-in

These sign-ins do not ask for a second factor:

- the CLI signing in from the browser (`sam auth login`): the browser session that approves it
  must already have passed the second factor,
- signing in with a personal access token, created in **Settings → Access**,
- [agent sign-in to a test instance](/docs/guides/agent-sign-in/), which the operator configured.

Turning two-factor on does not revoke tokens you already have. Review **Settings → Access** and
revoke the tokens you no longer use. Sessions from these sign-ins never count as a fresh check, so
changes that ask again must be made in the browser.

**Sessions created before your installation had two-factor are the exception.** A CLI or token
session signed in before the update carries no marker saying it came from one of these sign-ins,
so once you turn two-factor on it is treated like any other session and answered with
`403 Verify your second factor to continue`. Sign in again (`sam auth login`, or a fresh token
sign-in) and the new session works as described above. Anything unattended that holds such a
session, such as a script, needs the same one-time sign-in. SAM does not exempt these older
sessions automatically, because the same exemption would let an old, possibly stolen, browser
session skip the second factor.

## Locked out

If you have lost your authenticator app, every passkey and every recovery code, ask a superadmin
of your installation. In **Admin → Users**, accounts with two-factor show a **2FA** badge and a
**Reset 2FA** button; the superadmin confirms with **Reset two-factor**. A reset removes every
method and recovery code for that account and signs out all of its sessions, so the person signs
in with their usual provider and sets two-factor up again. The account owner is emailed (once, as above). The
superadmin is asked for their own fresh second factor first, if they have one. Confirm who is
asking before you reset an account: a reset hands it to whoever controls its first sign-in method.

### When the locked-out account is the only superadmin

No one can use **Admin → Users**, so the reset has to happen in the database. The installation
operator runs, against the installation's D1 database (replace `USER_ID`):

```sql
DELETE FROM user_totp_factors WHERE user_id = 'USER_ID';
DELETE FROM user_passkeys WHERE user_id = 'USER_ID';
DELETE FROM user_recovery_codes WHERE user_id = 'USER_ID';
DELETE FROM user_two_factor_attempts WHERE user_id = 'USER_ID';
DELETE FROM sessions WHERE user_id = 'USER_ID';
UPDATE users SET two_factor_enabled = 0 WHERE id = 'USER_ID';
```

## For administrators

- Passkeys are bound to `app.<BASE_DOMAIN>` and are created and used only there, so workspace
  pages on other subdomains cannot ask for them. Changing `BASE_DOMAIN` invalidates every
  registered passkey; authenticator apps and recovery codes keep working.
- Authenticator secrets are stored encrypted with the installation's credential key and are
  re-encrypted by a self-hosted key rotation. Recovery codes are stored only as keyed hashes.
- Two-factor alerts come from the same sender as other SAM security alerts, so they need email
  sending configured.
