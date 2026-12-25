/**
 * Self-hosted RS256 JWT key rotation with a bounded overlap window.
 *
 * Real jose, real generated RSA key pairs. "Before rotation" tokens are minted by the real signers
 * running with the previous key pair as the current key, exactly as an install signed them before
 * it rotated.
 */
import Database from 'better-sqlite3';
import {
  createLocalJWKSet,
  decodeProtectedHeader,
  exportJWK,
  exportPKCS8,
  exportSPKI,
  generateKeyPair,
  importPKCS8,
  importSPKI,
  jwtVerify,
  SignJWT,
} from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import {
  enableSelfHostRotationScope,
  resetSelfHostRotationScopeForTests,
} from '../../../src/services/encryption-key-fallback';
import {
  getJWKS,
  shouldRefreshCallbackToken,
  signCallbackToken,
  signLocalForwardToken,
  signPortAccessToken,
  signWorkspaceConnectionToken,
  verifyCallbackToken,
  verifyLocalForwardToken,
  verifyPortAccessToken,
  verifyPublishJobClaims,
  verifyWorkspaceConnectionToken,
} from '../../../src/services/jwt';
import {
  activePreviousJwtKey,
  LEGACY_JWT_KEY_ID,
  parsePreviousJwtKeyUntil,
} from '../../../src/services/jwt-keys';
import { verifyPlatformJwt } from '../../../src/services/jwt-verify';
import { signPublishJobToken } from '../../../src/services/publish-job-token';
import {
  getWorkloadJWKS,
  signWorkloadIdentityToken,
} from '../../../src/services/workload-identity-token';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

// These tests model a self-hosted box: the celld wrapper turns the rotation scope on
// (selfhost/runtime-secrets.ts registerRotationKeys). Cloudflare, where it stays off, is covered
// by tests/unit/services/rotation-scope-cloudflare.test.ts.
beforeEach(() => enableSelfHostRotationScope());
afterEach(() => resetSelfHostRotationScopeForTests());

interface PemPair {
  privateKey: string;
  publicKey: string;
}

async function pemPair(): Promise<PemPair> {
  const pair = await generateKeyPair('RS256', { extractable: true });
  return {
    privateKey: await exportPKCS8(pair.privateKey),
    publicKey: await exportSPKI(pair.publicKey),
  };
}

const BASE_DOMAIN = 'example.test';
const ISSUER = `https://api.${BASE_DOMAIN}`;
const HOUR_MS = 60 * 60 * 1000;
const NEW_KID = 'sam-2026-11-13';

let current: PemPair;
let previous: PemPair;
let unrelated: PemPair;
let sqlite: Database.Database;
let database: D1Database;

beforeAll(async () => {
  [current, previous, unrelated] = await Promise.all([pemPair(), pemPair(), pemPair()]);
});

beforeEach(() => {
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema as unknown as Record<string, unknown>);
  database = createSqliteD1(sqlite);
});

afterEach(() => sqlite.close());

function keyEnv(pair: PemPair, extra: Partial<Env> = {}): Env {
  return {
    DATABASE: database,
    BASE_DOMAIN,
    JWT_PRIVATE_KEY: pair.privateKey,
    JWT_PUBLIC_KEY: pair.publicKey,
    ...extra,
  } as unknown as Env;
}

/** The install before it rotated: the previous pair is the current key, no rotation variables. */
function beforeRotationEnv(): Env {
  return keyEnv(previous);
}

/** The install after it rotated, with the previous public key retained until `until`. */
function rotatedEnv(until: string | undefined, extra: Partial<Env> = {}): Env {
  return keyEnv(current, {
    JWT_KEY_ID: NEW_KID,
    JWT_PUBLIC_KEY_PREVIOUS: previous.publicKey,
    ...(until === undefined ? {} : { JWT_PUBLIC_KEY_PREVIOUS_UNTIL: until }),
    ...extra,
  });
}

const inOneHour = () => new Date(Date.now() + HOUR_MS).toISOString();
const oneHourAgo = () => new Date(Date.now() - HOUR_MS).toISOString();

interface VerifierCase {
  name: string;
  sign: (env: Env) => Promise<string>;
  verify: (token: string, env: Env) => Promise<unknown>;
  accepted: Record<string, unknown>;
  /** How this verifier reports a token it does not trust. */
  refusal: Record<string, unknown>;
  /** Only callback tokens (held by VM agents for hours) may use the rotation's previous key. */
  previousAccepted: boolean;
}

const SIGNATURE_REFUSAL = { code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' };

const verifiers: VerifierCase[] = [
  {
    name: 'verifyPublishJobClaims',
    sign: (env) =>
      signPublishJobToken(
        env,
        {
          jobId: 'job-1',
          projectId: 'project-1',
          environmentId: 'env-1',
          agentProfileId: 'profile-1',
          attempt: 1,
        },
        Date.now() + HOUR_MS
      ),
    verify: (token, env) => verifyPublishJobClaims(env, token),
    accepted: { jobId: 'job-1', projectId: 'project-1', attempt: 1 },
    refusal: { statusCode: 401, error: 'UNAUTHORIZED' },
    previousAccepted: false,
  },
  {
    name: 'verifyCallbackToken',
    sign: (env) => signCallbackToken('ws-1', env, { callbackGeneration: null }),
    verify: (token, env) => verifyCallbackToken(token, env, { expectedScope: 'workspace' }),
    accepted: { workspace: 'ws-1', type: 'callback', scope: 'workspace' },
    refusal: { statusCode: 401, error: 'UNAUTHORIZED' },
    previousAccepted: true,
  },
  {
    name: 'verifyWorkspaceConnectionToken',
    sign: async (env) => (await signWorkspaceConnectionToken('user-1', 'ws-1', env)).token,
    verify: verifyWorkspaceConnectionToken,
    accepted: { workspace: 'ws-1', subject: 'user-1' },
    refusal: SIGNATURE_REFUSAL,
    previousAccepted: false,
  },
  {
    name: 'verifyPortAccessToken',
    sign: (env) => signPortAccessToken('user-1', 'ws-1', 3000, env),
    verify: verifyPortAccessToken,
    accepted: { workspace: 'ws-1', port: 3000, subject: 'user-1' },
    refusal: SIGNATURE_REFUSAL,
    previousAccepted: false,
  },
  {
    name: 'verifyLocalForwardToken',
    sign: async (env) =>
      (
        await signLocalForwardToken(
          {
            userId: 'user-1',
            workspaceId: 'ws-1',
            nodeId: 'node-1',
            remotePort: 3000,
            mode: 'http',
            localAuthority: '127.0.0.1:3000',
          },
          env
        )
      ).token,
    verify: verifyLocalForwardToken,
    accepted: { userId: 'user-1', workspaceId: 'ws-1', nodeId: 'node-1', remotePort: 3000 },
    refusal: SIGNATURE_REFUSAL,
    previousAccepted: false,
  },
];

describe('activePreviousJwtKey', () => {
  const now = Date.parse('2026-11-13T12:00:00Z');
  const env = (extra: Partial<Env>) =>
    ({ JWT_PUBLIC_KEY_PREVIOUS: 'PEM', ...extra }) as unknown as Env;

  it('is active strictly before UNTIL and carries the configured kid', () => {
    expect(
      activePreviousJwtKey(
        env({ JWT_PUBLIC_KEY_PREVIOUS_UNTIL: '2026-11-14T00:00:00Z', JWT_PREVIOUS_KEY_ID: 'old' }),
        now
      )
    ).toEqual({ publicKeyPem: 'PEM', kid: 'old', untilMs: Date.parse('2026-11-14T00:00:00Z') });
  });

  it('defaults the previous kid to the legacy key-YYYY-MM value', () => {
    expect(
      activePreviousJwtKey(env({ JWT_PUBLIC_KEY_PREVIOUS_UNTIL: '2026-11-14T00:00:00+02:00' }), now)
        ?.kid
    ).toBe(LEGACY_JWT_KEY_ID);
  });

  it('is inactive at and after UNTIL', () => {
    expect(
      activePreviousJwtKey(env({ JWT_PUBLIC_KEY_PREVIOUS_UNTIL: '2026-11-13T12:00:00Z' }), now)
    ).toBeNull();
    expect(
      activePreviousJwtKey(env({ JWT_PUBLIC_KEY_PREVIOUS_UNTIL: '2026-11-13T11:59:59Z' }), now)
    ).toBeNull();
  });

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['whitespace', '   '],
    ['garbage', 'not-a-date'],
    ['date only', '2026-12-01'],
    ['no offset (local time)', '2026-12-01T00:00:00'],
    ['impossible date', '2026-13-45T00:00:00Z'],
    ['free-form date', 'December 1, 2026'],
  ])('fails closed when UNTIL is %s', (_label, until) => {
    expect(parsePreviousJwtKeyUntil(until)).toBeNull();
    expect(
      activePreviousJwtKey(
        env(until === undefined ? {} : { JWT_PUBLIC_KEY_PREVIOUS_UNTIL: until }),
        now
      )
    ).toBeNull();
  });

  it('is inactive without a previous key even when UNTIL is valid', () => {
    expect(
      activePreviousJwtKey(
        { JWT_PUBLIC_KEY_PREVIOUS_UNTIL: '2026-11-14T00:00:00Z' } as unknown as Env,
        now
      )
    ).toBeNull();
  });
});

describe.each(verifiers)('$name across a key rotation', (verifier) => {
  it('accepts a previous-key token in the window only if it is a callback token', async () => {
    const token = await verifier.sign(beforeRotationEnv());
    const result = verifier.verify(token, rotatedEnv(inOneHour()));
    if (verifier.previousAccepted) {
      await expect(result).resolves.toMatchObject(verifier.accepted);
    } else {
      // Short-lived and re-minted by its holder: the believed-exposed key is not trusted for it.
      await expect(result).rejects.toMatchObject(verifier.refusal);
    }
  });

  it('accepts a token the current key signs (liveness of the current path)', async () => {
    const env = rotatedEnv(inOneHour());
    await expect(verifier.verify(await verifier.sign(env), env)).resolves.toMatchObject(
      verifier.accepted
    );
  });

  it('refuses a previous-key token once UNTIL has passed', async () => {
    const token = await verifier.sign(beforeRotationEnv());
    await expect(verifier.verify(token, rotatedEnv(oneHourAgo()))).rejects.toMatchObject(
      verifier.refusal
    );
  });

  it('refuses a previous-key token when UNTIL is absent', async () => {
    const token = await verifier.sign(beforeRotationEnv());
    await expect(verifier.verify(token, rotatedEnv(undefined))).rejects.toMatchObject(
      verifier.refusal
    );
  });

  it('refuses a previous-key token when UNTIL is garbage', async () => {
    const token = await verifier.sign(beforeRotationEnv());
    await expect(verifier.verify(token, rotatedEnv('next tuesday'))).rejects.toMatchObject(
      verifier.refusal
    );
  });

  it('refuses a token signed by an unrelated key even while the window is open', async () => {
    const token = await verifier.sign(keyEnv(unrelated));
    await expect(verifier.verify(token, rotatedEnv(inOneHour()))).rejects.toMatchObject(
      verifier.refusal
    );
  });

  it('refuses a previous-key token whose previous public key is malformed', async () => {
    const token = await verifier.sign(beforeRotationEnv());
    const env = rotatedEnv(inOneHour(), { JWT_PUBLIC_KEY_PREVIOUS: 'not a pem' });
    await expect(verifier.verify(token, env)).rejects.toMatchObject(verifier.refusal);
  });
});

describe('claim checks on the previous-key path', () => {
  async function previousKeyCallbackToken(build: (jwt: SignJWT) => SignJWT): Promise<string> {
    const jwt = new SignJWT({ workspace: 'ws-1', type: 'callback', scope: 'workspace' })
      .setProtectedHeader({ alg: 'RS256', kid: LEGACY_JWT_KEY_ID })
      .setIssuedAt();
    return build(jwt).sign(await importPKCS8(previous.privateKey, 'RS256'));
  }

  it('refuses a wrong audience on the callback verifier with 401', async () => {
    const token = (await signWorkspaceConnectionToken('user-1', 'ws-1', beforeRotationEnv())).token;
    await expect(verifyCallbackToken(token, rotatedEnv(inOneHour()))).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it('refuses a wrong issuer', async () => {
    const token = await previousKeyCallbackToken((jwt) =>
      jwt
        .setIssuer('https://api.other.test')
        .setAudience('workspace-callback')
        .setExpirationTime('5m')
    );
    await expect(verifyCallbackToken(token, rotatedEnv(inOneHour()))).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it('refuses an expired token', async () => {
    const past = Math.floor(Date.now() / 1000) - 600;
    const token = await previousKeyCallbackToken((jwt) =>
      jwt
        .setIssuer(ISSUER)
        .setAudience('workspace-callback')
        .setIssuedAt(past)
        .setExpirationTime(past + 60)
    );
    await expect(verifyCallbackToken(token, rotatedEnv(inOneHour()))).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it('control: the same hand-built token with valid claims is accepted', async () => {
    const token = await previousKeyCallbackToken((jwt) =>
      jwt.setIssuer(ISSUER).setAudience('workspace-callback').setExpirationTime('5m')
    );
    await expect(verifyCallbackToken(token, rotatedEnv(inOneHour()))).resolves.toMatchObject({
      workspace: 'ws-1',
    });
  });

  it('verifyPlatformJwt honours the window at the instant it is given, and only when allowed', async () => {
    const token = (await signWorkspaceConnectionToken('user-1', 'ws-1', beforeRotationEnv())).token;
    const until = Date.now() + HOUR_MS;
    const env = rotatedEnv(new Date(until).toISOString());
    const options = { issuer: ISSUER, audience: 'workspace-terminal' };
    await expect(verifyPlatformJwt(token, env, options, until - 1, true)).resolves.toBeDefined();
    await expect(verifyPlatformJwt(token, env, options, until, true)).rejects.toMatchObject(
      SIGNATURE_REFUSAL
    );
    await expect(verifyPlatformJwt(token, env, options, until - 1)).rejects.toMatchObject(
      SIGNATURE_REFUSAL
    );
  });
});

describe('shouldRefreshCallbackToken after a rotation', () => {
  it('refreshes a fresh token signed under another kid once JWT_KEY_ID is set', async () => {
    const oldToken = await signCallbackToken('ws-1', beforeRotationEnv(), {
      callbackGeneration: null,
    });
    expect(shouldRefreshCallbackToken(oldToken, rotatedEnv(inOneHour()))).toBe(true);
    const newToken = await signCallbackToken('ws-1', rotatedEnv(inOneHour()), {
      callbackGeneration: null,
    });
    expect(shouldRefreshCallbackToken(newToken, rotatedEnv(inOneHour()))).toBe(false);
  });

  it('control: without JWT_KEY_ID a fresh token is not refreshed (Cloudflare behaviour)', async () => {
    const token = await signCallbackToken('ws-1', beforeRotationEnv(), {
      callbackGeneration: null,
    });
    expect(shouldRefreshCallbackToken(token, beforeRotationEnv())).toBe(false);
  });
});

describe('/.well-known/jwks.json', () => {
  it('with no rotation variables: one key, kid key-YYYY-MM, signed tokens carry it', async () => {
    const env = keyEnv(current);
    const now = new Date();
    const expectedKid = `key-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    expect(LEGACY_JWT_KEY_ID).toBe(expectedKid);
    expect(await getJWKS(env)).toEqual({
      keys: [
        {
          ...(await exportJWK(await importSPKI(current.publicKey, 'RS256'))),
          kid: expectedKid,
          use: 'sig',
          alg: 'RS256',
        },
      ],
    });
    const token = await signCallbackToken('ws-1', env, { callbackGeneration: null });
    expect(decodeProtectedHeader(token).kid).toBe(expectedKid);
    expect(
      decodeProtectedHeader((await signWorkspaceConnectionToken('u', 'ws-1', env)).token).kid
    ).toBe(expectedKid);
  });

  it('signs and publishes the current key under JWT_KEY_ID when set', async () => {
    const env = keyEnv(current, { JWT_KEY_ID: NEW_KID });
    const { keys } = await getJWKS(env);
    expect(keys.map((key) => key.kid)).toEqual([NEW_KID]);
    const token = await signPortAccessToken('user-1', 'ws-1', 3000, env);
    expect(decodeProtectedHeader(token).kid).toBe(NEW_KID);
  });

  it('publishes only the current key during the window: VM agents never trust the old key', async () => {
    const env = rotatedEnv(inOneHour());
    const jwks = await getJWKS(env);
    expect(jwks.keys.map((key) => key.kid)).toEqual([NEW_KID]);
    const keySet = createLocalJWKSet(jwks);
    const oldToken = (await signWorkspaceConnectionToken('user-1', 'ws-1', beforeRotationEnv()))
      .token;
    const newToken = (await signWorkspaceConnectionToken('user-1', 'ws-1', env)).token;
    await expect(jwtVerify(oldToken, keySet, { issuer: ISSUER })).rejects.toThrow();
    await expect(jwtVerify(newToken, keySet, { issuer: ISSUER })).resolves.toBeDefined();
  });

  it('publishes only the current key after UNTIL', async () => {
    const { keys } = await getJWKS(rotatedEnv(oneHourAgo()));
    expect(keys.map((key) => key.kid)).toEqual([NEW_KID]);
  });

  it('publishes only the current key when the two kids would collide', async () => {
    const env = keyEnv(current, {
      JWT_PUBLIC_KEY_PREVIOUS: previous.publicKey,
      JWT_PUBLIC_KEY_PREVIOUS_UNTIL: inOneHour(),
    });
    const { keys } = await getJWKS(env);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({
      kid: LEGACY_JWT_KEY_ID,
      n: (await exportJWK(await importSPKI(current.publicKey, 'RS256'))).n,
    });
  });

  it('still serves the current key when the previous key is malformed', async () => {
    const { keys } = await getJWKS(rotatedEnv(inOneHour(), { JWT_PUBLIC_KEY_PREVIOUS: 'bad' }));
    expect(keys.map((key) => key.kid)).toEqual([NEW_KID]);
  });
});

describe('/oidc/.well-known/jwks.json', () => {
  const claims = {
    project_id: 'project',
    user_id: 'user',
    chat_session_id: 'chat',
    agent_session_id: 'runtime',
    workspace_id: 'workspace',
    agent_profile_id: 'profile',
  };

  it('with no rotation variables: one key', async () => {
    expect((await getWorkloadJWKS(keyEnv(current))).keys).toHaveLength(1);
  });

  it('publishes only the current key during the window: relying parties never trust the old key', async () => {
    const env = rotatedEnv(inOneHour());
    const jwks = await getWorkloadJWKS(env);
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]?.kid).toBe((await getWorkloadJWKS(keyEnv(current))).keys[0]?.kid);
    const keySet = createLocalJWKSet(jwks);
    const oldToken = await signWorkloadIdentityToken(beforeRotationEnv(), claims, 'vault.example');
    const newToken = await signWorkloadIdentityToken(env, claims, 'vault.example');
    await expect(jwtVerify(oldToken, keySet, { audience: 'vault.example' })).rejects.toThrow();
    await expect(jwtVerify(newToken, keySet, { audience: 'vault.example' })).resolves.toBeDefined();
  });

  it('publishes only the current key after UNTIL or when UNTIL is absent', async () => {
    expect((await getWorkloadJWKS(rotatedEnv(oneHourAgo()))).keys).toHaveLength(1);
    expect((await getWorkloadJWKS(rotatedEnv(undefined))).keys).toHaveLength(1);
  });
});

it('overlap never revives a retired runtime generation', async () => {
  sqlite
    .prepare(
      "INSERT INTO workspaces (id,user_id,name,status,callback_generation) VALUES ('ws-1','user-1','workspace','running','gen-b')"
    )
    .run();
  const retired = await signCallbackToken('ws-1', beforeRotationEnv(), {
    callbackGeneration: 'gen-a',
  });
  const live = await signCallbackToken('ws-1', beforeRotationEnv(), {
    callbackGeneration: 'gen-b',
  });
  const env = rotatedEnv(inOneHour());
  await expect(verifyCallbackToken(retired, env)).rejects.toMatchObject({ statusCode: 401 });
  await expect(verifyCallbackToken(live, env)).resolves.toMatchObject({
    callbackGeneration: 'gen-b',
  });
});
