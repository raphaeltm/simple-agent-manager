/**
 * Passkeys (WebAuthn) as a second factor, through `@simplewebauthn/server`.
 *
 * Ceremony challenges live in BetterAuth's `verifications` table (D1, strongly consistent; KV
 * could serve a stale read between the two halves of a ceremony), keyed by purpose and session
 * id, single use (deleted by the read that consumes them), and short-lived.
 */
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';

import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { ulid } from '../../lib/ulid';
import { errors } from '../../middleware/error';
import { webAuthnRelyingParty } from './config';

/** How long a browser has to finish a ceremony; also the browser-side timeout. */
export const PASSKEY_CEREMONY_TIMEOUT_MS = 5 * 60 * 1000;
/** Passkeys one account may register; enough for every device, bounded for list reads. */
export const MAX_PASSKEYS_PER_USER = 20;

type CeremonyPurpose = 'register' | 'authenticate';

function challengeIdentifier(purpose: CeremonyPurpose, sessionId: string): string {
  return `two-factor:passkey:${purpose}:${sessionId}`;
}

async function storeChallenge(
  env: Env,
  purpose: CeremonyPurpose,
  sessionId: string,
  challenge: string
): Promise<void> {
  const identifier = challengeIdentifier(purpose, sessionId);
  const now = Date.now();
  await env.DATABASE.batch([
    env.DATABASE.prepare('DELETE FROM verifications WHERE identifier = ?').bind(identifier),
    env.DATABASE.prepare(
      `INSERT INTO verifications (id, identifier, value, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(ulid(), identifier, challenge, now + PASSKEY_CEREMONY_TIMEOUT_MS, now, now),
  ]);
}

/** Take the session's pending challenge for `purpose`: returned once, then gone. */
async function takeChallenge(
  env: Env,
  purpose: CeremonyPurpose,
  sessionId: string
): Promise<string | null> {
  const row = await env.DATABASE.prepare(
    'DELETE FROM verifications WHERE identifier = ? AND expires_at > ? RETURNING value'
  )
    .bind(challengeIdentifier(purpose, sessionId), Date.now())
    .first<{ value: unknown }>();
  return typeof row?.value === 'string' ? row.value : null;
}

interface StoredPasskey {
  id: string;
  credentialId: string;
  publicKey: Uint8Array<ArrayBuffer>;
  counter: number;
  transports: string[] | undefined;
}

function parseTransports(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((t): t is string => typeof t === 'string')
      : undefined;
  } catch {
    return undefined;
  }
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The user's passkeys; a malformed row is skipped and logged, never fatal (rule 50). */
async function listStoredPasskeys(env: Env, userId: string): Promise<StoredPasskey[]> {
  const { results } = await env.DATABASE.prepare(
    `SELECT id, credential_id, public_key, counter, transports FROM user_passkeys
     WHERE user_id = ? ORDER BY created_at, id`
  )
    .bind(userId)
    .all<Record<string, unknown>>();
  const out: StoredPasskey[] = [];
  for (const row of results ?? []) {
    try {
      if (
        typeof row.id !== 'string' ||
        typeof row.credential_id !== 'string' ||
        typeof row.public_key !== 'string'
      ) {
        throw new Error('missing id, credential_id or public_key');
      }
      out.push({
        id: row.id,
        credentialId: row.credential_id,
        publicKey: base64UrlToBytes(row.public_key),
        counter: typeof row.counter === 'number' ? row.counter : 0,
        transports: parseTransports(row.transports),
      });
    } catch (err) {
      log.warn('two_factor.passkey_row_skipped', {
        userId,
        rowId: String(row.id),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}

export async function passkeyRegistrationOptions(
  env: Env,
  input: { sessionId: string; user: { id: string; email: string; name: string | null } }
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const existing = await listStoredPasskeys(env, input.user.id);
  if (existing.length >= MAX_PASSKEYS_PER_USER) {
    throw errors.badRequest(`You can register up to ${MAX_PASSKEYS_PER_USER} passkeys`);
  }
  const rp = webAuthnRelyingParty(env);
  const options = await generateRegistrationOptions({
    rpName: rp.rpName,
    rpID: rp.rpID,
    userName: input.user.email,
    userDisplayName: input.user.name || input.user.email,
    // Copied into a plain ArrayBuffer: the library's type does not accept a shared buffer.
    userID: new Uint8Array(new TextEncoder().encode(input.user.id)),
    timeout: PASSKEY_CEREMONY_TIMEOUT_MS,
    attestationType: 'none',
    excludeCredentials: existing.map((p) => ({ id: p.credentialId, transports: p.transports })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  });
  await storeChallenge(env, 'register', input.sessionId, options.challenge);
  return options;
}

export async function registerPasskey(
  env: Env,
  input: { sessionId: string; userId: string; name: string; response: RegistrationResponseJSON }
): Promise<{ id: string }> {
  const challenge = await takeChallenge(env, 'register', input.sessionId);
  if (!challenge) throw errors.badRequest('Passkey setup expired. Try again.');
  const rp = webAuthnRelyingParty(env);
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: challenge,
      expectedOrigin: rp.expectedOrigins,
      expectedRPID: rp.rpID,
      requireUserVerification: false,
    });
  } catch (err) {
    log.warn('two_factor.passkey_registration_rejected', {
      userId: input.userId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw errors.badRequest('The passkey could not be verified');
  }
  if (!verification.verified) throw errors.badRequest('The passkey could not be verified');
  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  const id = ulid();
  const result = await env.DATABASE.prepare(
    `INSERT INTO user_passkeys
       (id, user_id, credential_id, public_key, counter, transports, device_type, backed_up,
        name, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM user_passkeys WHERE user_id = ?) < ?
     ON CONFLICT(credential_id) DO NOTHING`
  )
    .bind(
      id,
      input.userId,
      credential.id,
      bytesToBase64Url(credential.publicKey),
      credential.counter,
      credential.transports ? JSON.stringify(credential.transports) : null,
      credentialDeviceType,
      credentialBackedUp ? 1 : 0,
      input.name,
      Date.now(),
      input.userId,
      MAX_PASSKEYS_PER_USER
    )
    .run();
  if (result.meta.changes !== 1) {
    throw errors.conflict('This passkey is already registered');
  }
  return { id };
}

export async function passkeyAuthenticationOptions(
  env: Env,
  input: { sessionId: string; userId: string }
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const passkeys = await listStoredPasskeys(env, input.userId);
  if (passkeys.length === 0) throw errors.badRequest('No passkeys are registered');
  const rp = webAuthnRelyingParty(env);
  const options = await generateAuthenticationOptions({
    rpID: rp.rpID,
    timeout: PASSKEY_CEREMONY_TIMEOUT_MS,
    userVerification: 'preferred',
    allowCredentials: passkeys.map((p) => ({ id: p.credentialId, transports: p.transports })),
  });
  await storeChallenge(env, 'authenticate', input.sessionId, options.challenge);
  return options;
}

/**
 * Verify an assertion from one of this user's own passkeys. A credential registered to another
 * account is not found, so it cannot satisfy this user's challenge.
 */
export async function verifyPasskeyAssertion(
  env: Env,
  input: { sessionId: string; userId: string; response: AuthenticationResponseJSON }
): Promise<boolean> {
  const challenge = await takeChallenge(env, 'authenticate', input.sessionId);
  if (!challenge) return false;
  const passkey = (await listStoredPasskeys(env, input.userId)).find(
    (p) => p.credentialId === input.response.id
  );
  if (!passkey) {
    log.warn('two_factor.passkey_unknown_credential', { userId: input.userId, action: 'rejected' });
    return false;
  }
  const rp = webAuthnRelyingParty(env);
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: challenge,
      expectedOrigin: rp.expectedOrigins,
      expectedRPID: rp.rpID,
      credential: {
        id: passkey.credentialId,
        publicKey: passkey.publicKey,
        counter: passkey.counter,
        transports: passkey.transports,
      },
      requireUserVerification: false,
    });
  } catch (err) {
    log.warn('two_factor.passkey_assertion_rejected', {
      userId: input.userId,
      passkeyId: passkey.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  if (!verification.verified) return false;
  await env.DATABASE.prepare(
    'UPDATE user_passkeys SET counter = ?, last_used_at = ? WHERE id = ? AND user_id = ?'
  )
    .bind(verification.authenticationInfo.newCounter, Date.now(), passkey.id, input.userId)
    .run();
  return true;
}

export async function deletePasskey(env: Env, userId: string, passkeyId: string): Promise<void> {
  const result = await env.DATABASE.prepare(
    'DELETE FROM user_passkeys WHERE id = ? AND user_id = ?'
  )
    .bind(passkeyId, userId)
    .run();
  if (result.meta.changes !== 1) throw errors.notFound('Passkey');
}
