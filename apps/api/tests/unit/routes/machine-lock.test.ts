/**
 * The lock of a person's own machine, through the real routes and the shipped migrations. SAM only
 * carries it: `packages/vm-agent/internal/machine/lock.go` checks codes and signatures.
 */
import { createHash } from 'node:crypto';

import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { handleAppError } from '../../../src/middleware/app-error-handler';
import {
  applyAllMigrations,
  createSqliteD1,
  withNumberedD1Bindings,
} from '../../helpers/sqlite-d1';

const state = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  session: {} as Record<string, unknown>,
}));
// Only signing in is replaced; what this person and session may do is decided by the real checks.
vi.mock('../../../src/middleware/auth', async (original) => ({
  ...(await original<typeof import('../../../src/middleware/auth')>()),
  requireAuth: () => (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    c.set('auth', { user: state.user, session: state.session });
    return next();
  },
}));
vi.mock('../../../src/middleware/rate-limit', () => ({
  rateLimit: () => (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../../../src/services/node-tunnel-provisioning', () => ({
  ensureNodeTunnelForProvisioning: vi.fn(async () => ({
    tunnelId: 't',
    tunnelName: 'n',
    hostname: 'h.vm.example.com',
    tunnelPort: '8444',
    connectorToken: 'connector',
  })),
}));
vi.mock('../../../src/services/jwt', () => ({
  signCurrentNodeCallbackToken: vi.fn(async (id: string) => `token-for-${id}`),
}));

import { machinesRoutes } from '../../../src/routes/machines';

type Joined = { id: string; key: string };
type Body = Record<string, any>;
const APP = { Origin: 'https://app.example.com' };
const TOOLS = [
  { id: 'docker', version: '27.3.1', latest: '29.1.2', source: 'docker', canUpdate: true },
];
const SETUP = 'a1'.repeat(32);
const OPEN = { state: 'off', passkeys: [], nonce: null };
const LOCKED = {
  state: 'on',
  passkeys: [{ id: 'key-1', name: 'My phone', addedAt: '2026-12-28T10:00:00Z' }],
  nonce: 'nonce-1',
};
const BROKEN = { state: 'broken', passkeys: [], nonce: null };
const SIGNATURE = {
  passkeyId: 'key-1',
  authenticatorData: 'YXV0aA',
  clientData: 'Y2xpZW50',
  signature: 'c2lnbmVk',
};
const PASSKEY = {
  passkeyId: 'key-1',
  publicKey: 'cHVibGlj',
  algorithm: -7,
  name: 'My phone',
  mac: 'b2'.repeat(32),
};

let sqlite: Database.Database;
let env: Env;
const app = new Hono<{ Bindings: Env }>();
app.onError(handleAppError);
app.route('/api/machines', machinesRoutes);

async function send(path: string, body?: unknown, headers: Record<string, string> = {}) {
  const pending: Promise<unknown>[] = [];
  const init = body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
  const res = await app.request(`/api/machines${path}`, init || {}, env, {
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    passThroughOnException: () => {},
  } as never);
  await Promise.all(pending);
  return { status: res.status, body: (await res.json()) as Body };
}

function signIn(id: string, session: Body = {}) {
  state.user = { id, role: 'user', status: 'active', twoFactorEnabled: true };
  state.session = {
    id: 's-1',
    agentSignIn: false,
    secondFactor: { method: 'totp', verifiedAtMs: Date.now() },
    ...session,
  };
  sqlite.prepare('UPDATE sessions SET user_id = ?').run(id);
}
const asMachine = (machine: Joined) => ({ Authorization: `Bearer ${machine.key}` });
const report = (machine: Joined, lock?: unknown) =>
  send(`/${machine.id}/token`, { tools: TOOLS, lock }, asMachine(machine));
const setup = (machine: Joined, body: object, key = machine) =>
  send(`/${machine.id}/lock-setup`, body, asMachine(key));
const answer = (machine: Joined, change: object = {}, headers: Record<string, string> = APP) =>
  send(`/${machine.id}/lock-setup/answer`, { setupId: SETUP, ...PASSKEY, ...change }, headers);
const finish = (machine: Joined, setupId?: string) =>
  send(`/${machine.id}/lock`, { lock: LOCKED, setupId }, asMachine(machine));
const ask = (machine: Joined, signature?: unknown) =>
  send(`/${machine.id}/tool-updates`, { tool: 'docker', signature }, APP);
const listed = async (machine: Joined): Promise<Body> =>
  (await send('')).body.machines.find((m: Body) => m.nodeId === machine.id);

async function join(name: string): Promise<Joined> {
  const created = await send('', { name, pool: { scope: 'user' } });
  const { body } = await send('/enroll', {
    code: created.body.code,
    installId: crypto.randomUUID(),
    facts: { hostname: name, os: 'linux', arch: 'amd64', vcpu: 4, memoryMb: 8000, diskGb: 50 },
  });
  const joined = { id: body.nodeId, key: body.machineKey };
  expect((await report(joined)).status).toBe(200);
  return joined;
}

let migrated: Buffer;
beforeAll(() => {
  const template = new Database(':memory:');
  applyAllMigrations(template);
  migrated = template.serialize();
  template.close();
});

let machine: Joined;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-28T10:00:00.000Z') });
  sqlite = new Database(migrated);
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(`
    INSERT INTO users (id, email, name, role, status, two_factor_enabled, created_at, updated_at) VALUES
      ('user-1', 'a@example.com', 'A', 'user', 'active', 1, 0, 0),
      ('user-2', 'b@example.com', 'B', 'superadmin', 'active', 1, 0, 0);
    INSERT INTO sessions (id, token, user_id, expires_at, created_at, updated_at)
      VALUES ('s-1', 's-1', 'user-1', 9e15, 0, 0)`);
  env = {
    DATABASE: withNumberedD1Bindings(createSqliteD1(sqlite)),
    BASE_DOMAIN: 'example.com',
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    AGENT_EMAIL: { send: async () => ({ messageId: 'm' }) },
  } as unknown as Env;
  signIn('user-1');
  machine = await join('Attic');
});
afterEach(() => {
  sqlite.close();
  vi.useRealTimers();
});

describe('a new passkey for a machine', () => {
  it('goes from the page to the machine, once, and the page shows what the machine then says', async () => {
    expect((await listed(machine)).lock).toBeNull();
    const started = await setup(machine, { id: SETUP, start: true });
    expect(started).toEqual({
      status: 200,
      body: { expiresAt: '2026-12-28T10:15:00.000Z', answer: null },
    });
    expect((await setup(machine, { id: SETUP })).body).toEqual(started.body);

    // Enough to tell a wrong code. It does not let anybody answer.
    const shown = (await listed(machine)).lockSetupHash;
    expect(shown).toBe(createHash('sha256').update(SETUP).digest('hex'));
    expect((await answer(machine, { setupId: shown })).status).toBe(409);
    expect(JSON.stringify((await send('')).body)).not.toContain(SETUP);
    expect((await answer(machine)).status).toBe(200);
    expect((await listed(machine)).lockSetupHash).toBeNull();
    // Whoever comes second changes nothing.
    expect((await answer(machine, { publicKey: 'b3RoZXI' })).status).toBe(409);
    expect((await setup(machine, { id: SETUP })).body.answer).toEqual(PASSKEY);
    // Only the machine says that it has a lock.
    expect((await listed(machine)).lock).toBeNull();

    expect((await finish(machine, SETUP)).status).toBe(200);
    expect((await listed(machine)).lock).toEqual(LOCKED);
    // The set-up is over.
    expect((await setup(machine, { id: SETUP })).status).toBe(409);
    expect((await answer(machine)).status).toBe(409);
  });

  it('needs the code of the command that runs now', async () => {
    expect((await answer(machine)).status).toBe(409);
    await setup(machine, { id: SETUP, start: true });
    expect((await answer(machine, { setupId: 'c3'.repeat(32) })).status).toBe(409);
    // The command runs again: the earlier code is over, also for the earlier command.
    const second = 'd4'.repeat(32);
    await setup(machine, { id: second, start: true });
    expect((await answer(machine)).status).toBe(409);
    expect((await setup(machine, { id: SETUP })).status).toBe(409);
    expect((await answer(machine, { setupId: second })).status).toBe(200);
  });

  it('ends only its own set-up, and removing the lock ends any', async () => {
    await setup(machine, { id: SETUP, start: true });
    const second = 'd4'.repeat(32);
    await setup(machine, { id: second, start: true });
    // The first command took its passkey before the second one started, and says so late.
    expect((await finish(machine, SETUP)).status).toBe(200);
    expect((await listed(machine)).lock).toEqual(LOCKED);
    expect((await answer(machine, { setupId: second })).status).toBe(200);
    expect((await setup(machine, { id: second })).body.answer).toEqual(PASSKEY);

    expect((await finish(machine)).status).toBe(200);
    expect((await setup(machine, { id: second })).status).toBe(409);
  });

  it('is refused after the code ran out', async () => {
    await setup(machine, { id: SETUP, start: true });
    vi.setSystemTime(Date.now() + 15 * 60_000);
    expect((await listed(machine)).lockSetupHash).toBeNull();
    expect((await answer(machine)).status).toBe(409);
    expect((await setup(machine, { id: SETUP })).status).toBe(410);
  });

  it('comes from the owner, in a browser on the page of SAM', async () => {
    const other = await join('Cellar');
    await setup(machine, { id: SETUP, start: true });
    signIn('user-2');
    expect((await answer(machine)).status).toBe(409);
    signIn('user-1', { agentSignIn: true });
    expect((await answer(machine)).status).toBe(403);
    signIn('user-1');
    expect((await answer(machine, {}, {})).status).toBe(403);
    expect((await answer(machine, {}, { Origin: 'https://evil.example.com' })).status).toBe(403);
    expect((await answer(other)).status).toBe(409);
    expect((await answer(machine)).status).toBe(200);
  });

  it('cannot start while an administrator has updates turned off, and says so', async () => {
    sqlite.exec(`
      INSERT INTO platform_settings (key, value, updated_by, updated_at)
      VALUES ('machines.toolUpdatesEnabled', 'false', 'user-2', 0)`);
    vi.setSystemTime(Date.now() + 61_000); // settings are remembered for a minute
    const refused = await setup(machine, { id: SETUP, start: true });
    expect([refused.status, refused.body.message]).toEqual([
      403,
      expect.stringContaining('turned off'),
    ]);
    expect((await answer(machine)).status).toBe(409);
  });

  it('is collected with the key of that machine only', async () => {
    const other = await join('Cellar');
    expect((await setup(machine, { id: SETUP, start: true }, other)).status).toBe(401);
    expect((await send(`/${machine.id}/lock`, { lock: LOCKED }, asMachine(other))).status).toBe(
      401
    );
    expect((await listed(machine)).lock).toBeNull();
    expect((await setup(machine, { id: SETUP, start: true })).status).toBe(200);
  });
});

describe('an update of a machine with a lock', () => {
  it('needs a signature, which goes to the machine as it came', async () => {
    await report(machine, LOCKED);
    const refused = await ask(machine);
    expect([refused.status, refused.body.message]).toEqual([
      409,
      expect.stringContaining('its own passkey'),
    ]);
    const asked = await ask(machine, SIGNATURE);
    expect(asked.status).toBe(202);
    expect((await report(machine, LOCKED)).body.toolUpdate).toEqual({
      id: asked.body.id,
      tool: 'docker',
      signature: SIGNATURE,
    });
  });

  it('can be refused by the machine before it starts, and then shows its new nonce', async () => {
    await report(machine, LOCKED);
    const { id } = (await ask(machine, SIGNATURE)).body;
    const next = { ...LOCKED, nonce: 'nonce-2' };
    const finished = await send(
      `/${machine.id}/tool-updates/${id}/finish`,
      { status: 'failed', problem: 'locked', lock: next },
      asMachine(machine)
    );
    expect(finished.status).toBe(200);
    expect(await listed(machine)).toMatchObject({
      lock: next,
      toolUpdate: { status: 'failed', problem: 'locked' },
    });
  });

  it('is not possible while the machine cannot read its lock', async () => {
    await report(machine, BROKEN);
    expect((await ask(machine, SIGNATURE)).status).toBe(409);
    await report(machine, OPEN);
    expect((await ask(machine)).status).toBe(202);
  });
});

it('keeps what it knows when a machine says something odd about its lock', async () => {
  await report(machine, LOCKED);
  for (const odd of ['off', { state: 'open' }, { ...OPEN, passkeys: [{}] }]) {
    expect((await report(machine, odd)).status).toBe(200);
    expect((await listed(machine)).lock).toEqual(LOCKED);
  }
  await report(machine, OPEN);
  expect((await listed(machine)).lock).toEqual(OPEN);
});

it('forgets the lock when the program on the machine no longer knows one', async () => {
  for (const nothing of [undefined, null]) {
    await report(machine, LOCKED);
    expect((await listed(machine)).lock).toEqual(LOCKED);
    await report(machine, nothing);
    expect((await listed(machine)).lock).toBeNull();
  }
});
