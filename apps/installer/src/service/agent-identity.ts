// Verification of a SAM workload identity (OIDC) token inside the installation service.
//
// A port of the SAM API's agent sign-in verifier (apps/api/src/services/agent-sign-in/verify.ts)
// to WebCrypto, with the same checks in the same order: header shape (RS256 with a key ID),
// signature against the issuer's published keys, exact issuer and audience, expiry, issue time
// and not-before with clock tolerance, a maximum age equal to SAM's maximum workload identity
// lifetime, then the SAM claim shape. Nothing in the token is trusted before the signature is.
//
// The issuer's keys are fetched from `${issuer}/.well-known/jwks.json` with a timeout, a size
// bound and no redirects, cached per isolate for the trust's `jwksCacheSeconds`, and refetched
// for an unknown key ID at most once per cooldown, so made-up key IDs cannot make the service
// hammer the issuer.
import type { AgentTrust } from './agent-trust';

/** SAM's maximum workload identity token lifetime (packages/shared/src/workload-identity.ts). */
export const MAX_WORKLOAD_IDENTITY_TOKEN_TTL_SECONDS = 600;
/** Minimum time between key refetches triggered by an unknown key ID (jose's default). */
export const JWKS_COOLDOWN_MS = 30000;
const MAX_TOKEN_LENGTH = 16384;
const MAX_JWKS_BYTES = 65536;
const MAX_ID_LENGTH = 256;

/** A rejection reason from a fixed set: safe to return to an unauthenticated caller. */
export type TokenRejection =
  | 'malformed'
  | 'algorithm'
  | 'unknown_key'
  | 'signature'
  | 'issuer'
  | 'audience'
  | 'expired'
  | 'not_yet_valid'
  | 'too_old'
  | 'claims';

export class TokenRejected extends Error {
  constructor(public readonly reason: TokenRejection) {
    super('Workload identity token rejected (' + reason + ')');
  }
}
/** The issuer's keys could not be read: nothing was proved about the token. */
export class IssuerKeysUnavailable extends Error {
  constructor() {
    super('The trusted issuer’s signing keys could not be fetched');
  }
}

export interface AgentClaims {
  iss: string;
  sub: string;
  jti: string;
  iat: number;
  exp: number;
  projectId: string;
  userId: string;
  agentProfileId: string | null;
  taskId: string | null;
  workspaceId: string | null;
}

interface CachedKeys {
  settings: string;
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
  /** When the last fetch was attempted, successful or not: bounds refetches. */
  attemptedAt: number;
  /** Set when the last attempt failed. */
  failed?: boolean;
}
const keysByIssuer = new Map<string, CachedKeys>();

export function resetIssuerKeyCacheForTest(): void {
  keysByIssuer.clear();
}

function base64UrlBytes(part: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) throw new TokenRejected('malformed');
  const padded =
    part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new TokenRejected('malformed');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function jsonPart(part: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(base64UrlBytes(part))
    );
  } catch (error) {
    if (error instanceof TokenRejected) throw error;
    throw new TokenRejected('malformed');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TokenRejected('malformed');
  return value as Record<string, unknown>;
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new IssuerKeysUnavailable();
  const decoder = new TextDecoder();
  let text = '',
    size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MAX_JWKS_BYTES) {
      await reader.cancel();
      throw new IssuerKeysUnavailable();
    }
    text += decoder.decode(part.value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

async function fetchKeys(trust: AgentTrust): Promise<Map<string, CryptoKey>> {
  let response: Response;
  try {
    response = await fetch(trust.issuer + '/.well-known/jwks.json', {
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(trust.jwksTimeoutSeconds * 1000),
    });
  } catch {
    throw new IssuerKeysUnavailable();
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new IssuerKeysUnavailable();
  }
  let document: unknown;
  try {
    document = await boundedJson(response);
  } catch {
    throw new IssuerKeysUnavailable();
  }
  const listed = (document as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(listed)) throw new IssuerKeysUnavailable();
  const keys = new Map<string, CryptoKey>();
  for (const jwk of listed.slice(0, 20)) {
    if (!jwk || typeof jwk !== 'object') continue;
    const entry = jwk as Record<string, unknown>;
    if (entry.kty !== 'RSA' || typeof entry.kid !== 'string' || !entry.kid) continue;
    if (entry.alg !== undefined && entry.alg !== 'RS256') continue;
    if (entry.use !== undefined && entry.use !== 'sig') continue;
    if (typeof entry.n !== 'string' || typeof entry.e !== 'string') continue;
    try {
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: 'RSA', n: entry.n, e: entry.e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      );
      keys.set(entry.kid, key);
    } catch {
      /* An unusable key is skipped; the others still verify. */
    }
  }
  return keys;
}

/**
 * The key for `kid`. Served from the cache while it is fresh (`jwksCacheSeconds`). A fetch is
 * attempted at most once per JWKS_COOLDOWN_MS per issuer, successful or not: unknown key IDs
 * and an unreachable issuer cannot make each request wait on the issuer's key document, which
 * would hold up the coordinator's request queue.
 */
async function issuerKey(trust: AgentTrust, kid: string, now: number): Promise<CryptoKey> {
  const settings = `${trust.jwksCacheSeconds}:${trust.jwksTimeoutSeconds}`;
  let cached = keysByIssuer.get(trust.issuer);
  if (cached && cached.settings !== settings) cached = undefined;
  const fresh = !!cached && now - cached.fetchedAt < trust.jwksCacheSeconds * 1000;
  const known = fresh ? cached?.keys.get(kid) : undefined;
  if (known) return known;
  if (cached && now - cached.attemptedAt < JWKS_COOLDOWN_MS) {
    if (cached.failed) throw new IssuerKeysUnavailable();
    throw new TokenRejected('unknown_key');
  }
  let keys: Map<string, CryptoKey>;
  try {
    keys = await fetchKeys(trust);
  } catch (error) {
    // Keys stay as they were (expired keys are never served); only the attempt is recorded.
    keysByIssuer.set(trust.issuer, {
      settings,
      keys: cached?.keys ?? new Map(),
      fetchedAt: cached?.fetchedAt ?? 0,
      attemptedAt: now,
      failed: true,
    });
    throw error;
  }
  keysByIssuer.set(trust.issuer, { settings, keys, fetchedAt: now, attemptedAt: now });
  const key = keys.get(kid);
  if (!key) throw new TokenRejected('unknown_key');
  return key;
}

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
const optionalId = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_ID_LENGTH) throw new TokenRejected('claims');
  return value || null;
};

/**
 * Verifies `token` for `trust` and `audience` (the service's own origin). Throws TokenRejected
 * for an unacceptable token and IssuerKeysUnavailable when the keys cannot be read.
 */
export async function verifyAgentToken(
  token: string,
  trust: AgentTrust,
  audience: string,
  now = Date.now()
): Promise<AgentClaims> {
  if (!token || token.length > MAX_TOKEN_LENGTH) throw new TokenRejected('malformed');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !part)) throw new TokenRejected('malformed');
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = jsonPart(headerPart);
  // RS256 only: keeps `alg: none` and HMAC tokens away from any key lookup.
  if (header.alg !== 'RS256') throw new TokenRejected('algorithm');
  if (header.crit !== undefined) throw new TokenRejected('malformed');
  if (typeof header.kid !== 'string' || !header.kid || header.kid.length > MAX_ID_LENGTH)
    throw new TokenRejected('unknown_key');
  const key = await issuerKey(trust, header.kid, now);
  const signed = new TextEncoder().encode(headerPart + '.' + payloadPart);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    base64UrlBytes(signaturePart),
    signed
  );
  if (!valid) throw new TokenRejected('signature');

  const claims = jsonPart(payloadPart);
  for (const name of ['iss', 'sub', 'aud', 'exp', 'iat', 'jti'])
    if (claims[name] === undefined) throw new TokenRejected('claims');
  if (claims.iss !== trust.issuer) throw new TokenRejected('issuer');
  const aud = claims.aud;
  if (!(aud === audience || (Array.isArray(aud) && aud.includes(audience))))
    throw new TokenRejected('audience');
  const seconds = Math.floor(now / 1000),
    tolerance = trust.clockToleranceSeconds;
  const { exp, iat, nbf } = claims;
  if (typeof exp !== 'number' || typeof iat !== 'number' || !Number.isFinite(exp + iat))
    throw new TokenRejected('claims');
  if (nbf !== undefined && (typeof nbf !== 'number' || !Number.isFinite(nbf)))
    throw new TokenRejected('claims');
  if (seconds - tolerance >= exp) throw new TokenRejected('expired');
  if (iat > seconds + tolerance) throw new TokenRejected('not_yet_valid');
  if (typeof nbf === 'number' && nbf > seconds + tolerance)
    throw new TokenRejected('not_yet_valid');
  if (seconds - iat - tolerance > MAX_WORKLOAD_IDENTITY_TOKEN_TTL_SECONDS)
    throw new TokenRejected('too_old');
  // A lifetime longer than any SAM issuer can mint is not a SAM workload token.
  if (exp - iat > MAX_WORKLOAD_IDENTITY_TOKEN_TTL_SECONDS) throw new TokenRejected('too_old');
  if (claims.type !== 'workload-identity') throw new TokenRejected('claims');
  if (!isId(claims.sub) || !isId(claims.jti) || !isId(claims.project_id) || !isId(claims.user_id))
    throw new TokenRejected('claims');
  return {
    iss: claims.iss as string,
    sub: claims.sub,
    jti: claims.jti,
    iat,
    exp,
    projectId: claims.project_id,
    userId: claims.user_id,
    agentProfileId: optionalId(claims.agent_profile_id),
    taskId: optionalId(claims.task_id),
    workspaceId: optionalId(claims.workspace_id),
  };
}
