/**
 * Single-use recovery codes: the way back in when the authenticator app and every passkey are
 * gone. Shown once, stored only as keyed hashes (`user_recovery_codes.code_hash`), consumed with
 * one guarded UPDATE so two sessions cannot both spend the same code.
 */
import { getTokenHashKey } from '../../lib/secrets';

export const RECOVERY_CODE_COUNT = 10;
/** Two groups of five from a 31-character alphabet: about 49.5 random bits per code. */
const GROUP_LENGTH = 5;
/** Lowercase letters and digits without look-alikes (0/o, 1/l/i). */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function randomGroup(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(GROUP_LENGTH));
  // 256 is not a multiple of 31: reject 248..255 so every character is equally likely.
  let out = '';
  for (const byte of bytes) {
    if (byte >= 248) return randomGroup();
    out += ALPHABET[byte % ALPHABET.length];
  }
  return out;
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes = new Set<string>();
  while (codes.size < count) codes.add(`${randomGroup()}-${randomGroup()}`);
  return [...codes];
}

/** Case, spaces and the dash are ignored, so "ABCDE FGHJK" matches "abcde-fghjk". */
export function normalizeRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * HMAC-SHA256 of the normalized code under the token-hash key (`getTokenHashKey`), the same key
 * SAM uses for its other stored bearer-token hashes; it stays fixed across a self-hosted
 * ENCRYPTION_KEY rotation, so issued codes keep working. A database copy alone cannot be used to
 * test guesses offline.
 */
export async function hashRecoveryCode(
  env: { ENCRYPTION_KEY: string; TOKEN_HASH_KEY?: string },
  code: string
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`two-factor-recovery-code:${getTokenHashKey(env)}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(normalizeRecoveryCode(code))
  );
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
