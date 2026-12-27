import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import { projectCredentialsRoutes } from '../../../src/routes/projects/credentials';
import { decrypt, encrypt } from '../../../src/services/encryption';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';
import { createCredentialsTestApp } from './credential-route-test-helpers';

const identity = vi.hoisted(() => ({ userId: 'owner' }));
vi.mock('../../../src/middleware/auth', () => ({
  requireAuth:
    () => (c: { set: (key: string, value: unknown) => void }, next: () => Promise<void>) => {
      c.set('auth', { user: { id: identity.userId } });
      return next();
    },
  requireApproved: () => (_c: unknown, next: () => Promise<void>) => next(),
  getUserId: () => identity.userId,
}));
// Catalog reconciliation is unrelated paid-provider discovery; persistence and CC sync stay real.
vi.mock('../../../src/services/capacity-pool-credential-lifecycle', () => ({
  reconcileCapacityPoolsForCredentialMutation: vi.fn(),
}));
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
let sqlite: Database.Database;
let env: Env;
let app: ReturnType<typeof createCredentialsTestApp>;

function credentials() {
  return sqlite.prepare('SELECT id,user_id,encrypted_token,iv FROM credentials ORDER BY id').all();
}
function mirrors() {
  return sqlite.prepare('SELECT * FROM cc_credentials ORDER BY id').all();
}
async function save(path: string, token = 'replacement-token', provider = 'hetzner') {
  return app.request(
    path,
    {
      method: path === '/api/credentials' ? 'POST' : 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, token }),
    },
    env
  );
}
function answer(status: number) {
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer replacement-token');
    return new Response(
      JSON.stringify(
        status === 200 ? { servers: [] } : { error: { code: 'unauthorized', message: 'refused' } }
      ),
      { status }
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
beforeEach(async () => {
  identity.userId = 'owner';
  sqlite = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  env = {
    DATABASE: createSqliteD1(sqlite),
    ENCRYPTION_KEY: KEY,
    KV: { get: async () => null, put: async () => undefined },
  } as unknown as Env;
  app = createCredentialsTestApp();
  app.onError(handleAppError);
  app.route('/api/projects', projectCredentialsRoutes);
  sqlite.exec(`INSERT INTO projects (id,user_id,name) VALUES ('project','owner','Test');
    INSERT INTO project_members (project_id,user_id,role,status) VALUES ('project','owner','owner','active')`);
  const sealed = await encrypt('working-token', KEY);
  for (const [id, projectId] of [
    ['user-credential', null],
    ['project-credential', 'project'],
  ] as const) {
    sqlite
      .prepare(
        `INSERT INTO credentials (id,user_id,project_id,provider,credential_type,encrypted_token,iv) VALUES (?,'owner',?,'hetzner','cloud-provider',?,?)`
      )
      .run(id, projectId, sealed.ciphertext, sealed.iv);
  }
  sqlite
    .prepare(
      `INSERT INTO cc_credentials (id,owner_id,kind,name,encrypted_token,iv,is_active) VALUES ('mirror','owner','cloud-provider','Working mirror',?,?,1)`
    )
    .run(sealed.ciphertext, sealed.iv);
});
afterEach(() => {
  sqlite.close();
  vi.unstubAllGlobals();
});

for (const path of ['/api/credentials', '/api/projects/project/cloud-credentials']) {
  describe(`cloud token save ${path}`, () => {
    it('saves a DigitalOcean account-probe 403 but refuses its 401, with owner control', async () => {
      sqlite.exec("UPDATE credentials SET provider='digitalocean'");
      answer(403);
      const warned = await save(path, 'replacement-token', 'digitalocean');
      expect(warned.status, await warned.clone().text()).toBe(200);
      expect(await warned.json()).toMatchObject({ validation: { valid: false, status: 403 } });
      const before = credentials();
      const beforeMirror = mirrors();
      answer(401);
      const rejected = await save(path, 'replacement-token', 'digitalocean');
      expect(rejected.status).toBe(400);
      expect(credentials()).toEqual(before);
      expect(mirrors()).toEqual(beforeMirror);
      answer(200);
      expect((await save(path, 'replacement-token', 'digitalocean')).status).toBe(200);
    });

    it.each([401, 403])(
      'rejects HTTP %s before changing SQL or CC mirrors, with successful owner control',
      async (status) => {
        const before = credentials();
        const beforeMirror = mirrors();
        const fetchMock = answer(status);
        const response = await save(path);
        expect(response.status, await response.clone().text()).toBe(400);
        expect(await response.json()).toMatchObject({
          message: expect.stringContaining(`(${status}`),
        });
        expect(credentials()).toEqual(before);
        expect(mirrors()).toEqual(beforeMirror);
        expect(fetchMock).toHaveBeenCalledOnce();
        // Same owner, same route, same candidate: a positive provider answer must save it.
        answer(200);
        const accepted = await save(path);
        expect(accepted.status).toBe(200);
        const id = path === '/api/credentials' ? 'user-credential' : 'project-credential';
        const row = sqlite
          .prepare('SELECT encrypted_token,iv FROM credentials WHERE id=?')
          .get(id) as { encrypted_token: string; iv: string };
        expect(await decrypt(row.encrypted_token, row.iv, KEY)).toBe('replacement-token');
        expect(mirrors()).not.toEqual(beforeMirror);
      }
    );

    it.each([429, 500, 503])(
      'control: HTTP %s cannot prove token invalid and does not block saving',
      async (status) => {
        answer(status);
        const response = await save(path);
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toMatchObject({ validation: { valid: false, status } });
        const id = path === '/api/credentials' ? 'user-credential' : 'project-credential';
        const row = sqlite
          .prepare('SELECT encrypted_token,iv FROM credentials WHERE id=?')
          .get(id) as { encrypted_token: string; iv: string };
        expect(await decrypt(row.encrypted_token, row.iv, KEY)).toBe('replacement-token');
      }
    );

    it.each(['timeout', 'provider offline'])(
      'control: %s check failure still saves',
      async (message) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => {
            throw new Error(message);
          })
        );
        const response = await save(path);
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toMatchObject({
          validation: { valid: false, message: expect.stringContaining('Could not validate') },
        });
        const id = path === '/api/credentials' ? 'user-credential' : 'project-credential';
        const row = sqlite
          .prepare('SELECT encrypted_token,iv FROM credentials WHERE id=?')
          .get(id) as { encrypted_token: string; iv: string };
        expect(await decrypt(row.encrypted_token, row.iv, KEY)).toBe('replacement-token');
      }
    );
  });
}

it('control: an unreadable stored row cannot cause a 500 on validation/save/list', async () => {
  sqlite.exec(
    "UPDATE credentials SET encrypted_token='unreadable',iv='bad' WHERE id='user-credential'"
  );
  answer(401);
  expect((await save('/api/credentials')).status).toBe(400);
  answer(200);
  expect((await save('/api/credentials')).status).toBe(200);
  expect((await app.request('/api/credentials', {}, env)).status).toBe(200);
});

it('control: an unrelated infrastructure error remains HTTP 500 in the production handler', async () => {
  answer(200);
  vi.spyOn(env.DATABASE, 'prepare').mockImplementation(() => {
    throw new Error('test infrastructure unavailable');
  });
  const response = await save('/api/credentials');
  expect(response.status).toBe(500);
});
