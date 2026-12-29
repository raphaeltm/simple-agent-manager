/**
 * Updating Docker on a person's own machine, through the real routes and the shipped migrations.
 * The person asks, the machine collects, takes and answers, as `packages/vm-agent/internal/machine`
 * does.
 */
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
import { totpCode } from '../../helpers/two-factor-harness';

const NOW = new Date('2026-12-28T10:00:00.000Z');
const state = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  session: {} as Record<string, unknown>,
  settings: {} as Record<string, unknown>,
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
vi.mock('../../../src/services/admin-settings-resolution', async (original) => {
  const real = await original<typeof import('../../../src/services/admin-settings-resolution')>();
  return {
    ...real,
    resolveAdminSetting: async (env: never, name: never) =>
      name in state.settings ? state.settings[name] : real.resolveAdminSetting(env, name),
    resolveAdminSettingDetailsMany: async (env: never, names: never[], options: never) =>
      (await real.resolveAdminSettingDetailsMany(env, names, options)).map((setting, i) =>
        names[i]! in state.settings ? { ...setting, value: state.settings[names[i]!] } : setting
      ),
  };
});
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
import { MACHINE_SETTINGS } from '../../../src/services/admin-settings-machine-definitions';
import { endOpenToolUpdates, recordMachineTools } from '../../../src/services/machine-tool-updates';
import {
  completeFactorEnrollment,
  confirmTotpSetup,
  issueRecoveryCodes,
  passkeyProof,
  removePasskey,
  removeTotp,
  resetTwoFactor,
  startTotpSetup,
} from '../../../src/services/two-factor/factors';

let sqlite: Database.Database;
let env: Env;
let emails: Array<{ to: string; subject: string; text: string }>;
const app = new Hono<{ Bindings: Env }>();
app.onError(handleAppError);
app.route('/api/machines', machinesRoutes);

const DOCKER = {
  id: 'docker',
  version: '27.3.1',
  latest: '29.1.2',
  source: 'docker',
  canUpdate: true,
};
const APP = { Origin: 'https://app.example.com' };
type Joined = { id: string; key: string };

async function request(path: string, init: RequestInit = {}) {
  const pending: Promise<unknown>[] = [];
  const res = await app.request(`/api/machines${path}`, init, env, {
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    passThroughOnException: () => {},
  } as never);
  const body = (await res.json()) as Record<string, any>;
  await Promise.all(pending);
  return { status: res.status, body };
}
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

/** A person signs in; `proof` is how long ago they used which second factor. */
function signIn(id: string, proof: { method: string; secondsAgo: number } | null, session = 's-1') {
  state.user = { id, role: 'user', status: 'active', twoFactorEnabled: proof !== null };
  state.session = {
    id: session,
    agentSignIn: false,
    secondFactor: proof
      ? { method: proof.method, verifiedAtMs: Date.now() - proof.secondsAgo * 1000 }
      : { method: null, verifiedAtMs: null },
  };
  sqlite.prepare('UPDATE users SET two_factor_enabled = ? WHERE id = ?').run(proof ? 1 : 0, id);
  sqlite
    .prepare(
      `INSERT INTO sessions (id, token, user_id, expires_at, created_at, updated_at)
       VALUES (?1, ?1, ?2, 9e15, 0, 0) ON CONFLICT DO UPDATE SET user_id = ?2`
    )
    .run({ 1: session, 2: id });
}
const confirm = (id = 'user-1') => signIn(id, { method: 'totp', secondsAgo: 0 });
const ask = (machine: Joined, tool = 'docker', headers: Record<string, string> = APP) =>
  post(`/${machine.id}/tool-updates`, { tool }, headers);

/** A machine of `user-1` joins and names its tools. */
async function join(name: string, tools: unknown = [DOCKER]): Promise<Joined> {
  const created = await post('', { name, pool: { scope: 'user' } });
  const { body } = await post('/enroll', {
    code: created.body.code,
    installId: crypto.randomUUID(),
    facts: { hostname: name, os: 'linux', arch: 'amd64', vcpu: 4, memoryMb: 8000, diskGb: 50 },
  });
  const machine = { id: body.nodeId, key: body.machineKey };
  await collect(machine, tools);
  return machine;
}
const asMachine = ({ key }: Joined) => ({ Authorization: `Bearer ${key}` });
/** What the machine does every few minutes: renew its token, and get an update that waits. */
async function collect(machine: Joined, tools?: unknown) {
  const { status, body } = await post(
    `/${machine.id}/token`,
    tools === undefined ? {} : { tools },
    asMachine(machine)
  );
  expect(status).toBe(200);
  expect(body.callbackToken).toBe(`token-for-${machine.id}`);
  return body.toolUpdate as { id: string; tool: string } | null;
}
const start = (machine: Joined, update: string) =>
  post(`/${machine.id}/tool-updates/${update}/start`, {}, asMachine(machine)).then((r) => r.status);
const finish = (machine: Joined, update: string, result: object) =>
  post(`/${machine.id}/tool-updates/${update}/finish`, result, asMachine(machine)).then(
    (r) => r.status
  );
const listed = async (machine: Joined) =>
  (await request('')).body.machines.find((m: { nodeId: string }) => m.nodeId === machine.id);
const updates = () =>
  sqlite.prepare('SELECT * FROM machine_tool_updates ORDER BY id').all() as Record<string, any>[];
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
const MINUTE = 60_000;

/** All shipped migrations, applied once and copied for each test. */
let migrated: Buffer;
beforeAll(() => {
  const template = new Database(':memory:');
  applyAllMigrations(template);
  migrated = template.serialize();
  template.close();
});

let machine: Joined;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  sqlite = new Database(migrated);
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(`
    INSERT INTO users (id, email, name, role, status, created_at, updated_at) VALUES
      ('user-1', 'a@example.com', 'A', 'user', 'active', 0, 0),
      ('user-2', 'b@example.com', 'B', 'superadmin', 'active', 0, 0)`);
  emails = [];
  env = {
    DATABASE: withNumberedD1Bindings(createSqliteD1(sqlite)),
    BASE_DOMAIN: 'example.com',
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    AGENT_EMAIL: {
      send: async (message: (typeof emails)[number]) => {
        emails.push(message);
        return { messageId: 'm' };
      },
    },
  } as unknown as Env;
  state.settings = {};
  confirm();
  machine = await join('Attic');
});
afterEach(() => {
  sqlite.close();
  vi.useRealTimers();
});

describe('asking for an update', () => {
  it('runs from the button to the result, and tells the owner by email', async () => {
    const asked = await ask(machine);
    expect(asked.status).toBe(202);
    expect(await listed(machine)).toMatchObject({
      tools: [{ id: 'docker', version: '27.3.1', latest: '29.1.2', old: true, canUpdate: true }],
      toolUpdate: { id: asked.body.id, tool: 'docker', status: 'requested', fromVersion: '27.3.1' },
    });
    // The machine gets a name. Nothing else about the update leaves SAM.
    expect(await collect(machine)).toEqual({ id: asked.body.id, tool: 'docker' });
    expect(await start(machine, asked.body.id)).toBe(200);
    expect((await listed(machine)).toolUpdate.status).toBe('running');
    expect(await collect(machine)).toBeNull();
    const result = { status: 'succeeded', fromVersion: '27.3.1', toVersion: '29.1.2' };
    expect(await finish(machine, asked.body.id, result)).toBe(200);
    expect((await listed(machine)).toolUpdate).toMatchObject({ ...result, problem: null });

    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ to: 'a@example.com' });
    expect(emails[0]!.text).toContain('Attic');
    expect(emails[0]!.text).toContain(`https://app.example.com/nodes/${machine.id}`);
  });

  it.each([
    ['has no second factor', () => signIn('user-1', null), 'SECOND_FACTOR_SETUP_REQUIRED'],
    [
      'used it too long ago',
      () => signIn('user-1', { method: 'totp', secondsAgo: 121 }),
      'SECOND_FACTOR_STEP_UP_REQUIRED',
    ],
    [
      'has a session made from a token',
      () => signIn('user-1', { method: 'credential', secondsAgo: 0 }),
      'SECOND_FACTOR_STEP_UP_REQUIRED',
    ],
  ])('refuses a person who %s', async (_who, become, code) => {
    become();
    const refused = await ask(machine);
    expect([refused.status, refused.body.error]).toEqual([403, code]);
    expect(updates()).toEqual([]);
    expect(await collect(machine)).toBeNull();
    expect(emails).toEqual([]);
    // Control: the same request counts with a fresh second factor.
    confirm();
    expect((await ask(machine)).status).toBe(202);
  });

  it('lets one confirmation start one update, on any machine', async () => {
    const second = await join('Cellar');
    expect((await ask(machine)).status).toBe(202);
    const reused = await ask(second);
    expect([reused.status, reused.body.error]).toEqual([403, 'SECOND_FACTOR_STEP_UP_REQUIRED']);
    // Not after the first one is over, either.
    const update = (await collect(machine))!;
    await start(machine, update.id);
    await finish(machine, update.id, { status: 'succeeded' });
    expect((await ask(machine)).status).toBe(403);
    pass(5_000);
    confirm();
    expect((await ask(second)).status).toBe(202);
  });

  describe('with a second factor that changed a short time ago', () => {
    const acting = { userId: 'user-1', sessionId: 's-1' };
    const addPasskey = (id: string) =>
      completeFactorEnrollment(env, {
        ...acting,
        method: 'passkey',
        proof: passkeyProof('user-1', id),
        write: env.DATABASE.prepare(
          `INSERT INTO user_passkeys (id, user_id, credential_id, public_key, name, created_at)
           VALUES (?, 'user-1', ?, 'key', 'Phone', ?) ON CONFLICT DO NOTHING`
        ).bind(id, id, Date.now()),
      });

    // Each is what someone can do who got into the account, before they ask for an update.
    it.each<[string, () => Promise<unknown>]>([
      [
        'an authenticator app on an account that had none',
        async () => {
          signIn('user-1', null);
          const { secret } = await startTotpSetup(env, { id: 'user-1', email: 'a@example.com' });
          const code = await totpCode(secret, Date.now());
          expect(await confirmTotpSetup(env, { ...acting, code })).not.toBeNull();
        },
      ],
      ['a passkey beside the one of the owner', () => addPasskey('new')],
      [
        'a passkey that is removed again',
        async () => {
          await addPasskey('new');
          await removePasskey(env, 'user-1', 'new');
        },
      ],
      ['new recovery codes', () => issueRecoveryCodes(env, acting)],
    ])('refuses after %s, for a day', async (_what, change) => {
      await addPasskey('old');
      pass(25 * 60 * MINUTE);
      confirm();
      await change();
      pass(1_000);
      confirm();
      const refused = await ask(machine);
      expect([refused.status, refused.body.error]).toEqual([403, 'SECOND_FACTOR_TOO_NEW']);
      expect(refused.body.message).toContain('in 24 hours');
      expect(updates()).toEqual([]);
      expect((await request('')).body.toolUpdates).toEqual({
        enabled: true,
        secondFactor: true,
        waitHours: 24,
        waitUntil: new Date(Date.now() - 1_000 + 24 * 60 * MINUTE).toISOString(),
      });

      pass(24 * 60 * MINUTE - 2_000);
      confirm();
      expect((await ask(machine)).body.message).toContain('in an hour');
      pass(1_000);
      confirm();
      expect((await request('')).body.toolUpdates.waitUntil).toBeNull();
      expect((await ask(machine)).status).toBe(202);
    });

    it('waits as long as the administrator says, and never less than a day', async () => {
      await addPasskey('new');
      state.settings['machines.toolUpdateFactorHours'] = 48;
      pass(25 * 60 * MINUTE);
      confirm();
      expect((await ask(machine)).body.error).toBe('SECOND_FACTOR_TOO_NEW');
      pass(24 * 60 * MINUTE);
      confirm();
      expect((await ask(machine)).status).toBe(202);
      // Whoever holds an administrator's session could shorten it before they add a factor.
      const setting = MACHINE_SETTINGS.find(
        ({ name }) => name === 'machines.toolUpdateFactorHours'
      )!;
      expect(setting.validate(23)).toBe(false);
      expect(setting.validate(24)).toBe(true);
    });

    it('does not wait when no factor changed', async () => {
      await addPasskey('old');
      pass(25 * 60 * MINUTE);
      await expect(removePasskey(env, 'user-1', 'gone')).rejects.toThrow('not found');
      await removeTotp(env, 'user-1');
      expect(await addPasskey('old')).toMatchObject({ added: false });
      confirm();
      expect((await ask(machine)).status).toBe(202);
    });

    it('takes back a request that waits when a factor changes', async () => {
      const { body } = await ask(machine);
      await addPasskey('new');
      expect(await start(machine, body.id)).toBe(409);
      expect(updates()).toMatchObject([{ status: 'requested' }]);
    });

    it('knows from the migration when the factors of an existing account changed', () => {
      const old = new Database(':memory:');
      applyAllMigrations(old, { before: '0284' });
      old.exec(`
        INSERT INTO users (id, email, two_factor_enabled, created_at, updated_at)
          VALUES ('a', 'a@example.com', 1, 0, 0), ('b', 'b@example.com', 0, 0, 0);
        INSERT INTO user_passkeys (id, user_id, credential_id, public_key, name, created_at)
          VALUES ('p', 'a', 'p', 'k', 'n', 50);
        INSERT INTO user_recovery_codes (id, user_id, code_hash, created_at) VALUES ('c', 'a', 'h', 70)`);
      applyAllMigrations(old, { from: '0284' });
      expect(
        old
          .prepare("SELECT two_factor_changed_at AS at FROM users WHERE id < 'c' ORDER BY id")
          .all()
      ).toEqual([{ at: 70 }, { at: null }]);
      old.close();
    });
  });

  it.each<[string, () => unknown]>([
    ['signs out', () => sqlite.exec("DELETE FROM sessions WHERE id = 's-1'")],
    ['loses their second factor by a reset', () => resetTwoFactor(env, 'user-1')],
    [
      'is signed out by time',
      () => sqlite.prepare("UPDATE sessions SET expires_at = ? WHERE id = 's-1'").run(Date.now()),
    ],
  ])('takes a request back when the person %s', async (_what, leave) => {
    // They stay signed in on another device, which did not ask.
    signIn('user-1', { method: 'totp', secondsAgo: 0 }, 's-2');
    confirm();
    const { body } = await ask(machine);
    await leave();
    expect(await start(machine, body.id)).toBe(409);
    expect(updates()).toMatchObject([{ status: 'requested' }]);
  });

  it('refuses an agent that is signed in as the person', async () => {
    state.session.agentSignIn = true;
    expect((await ask(machine)).status).toBe(403);
    expect(updates()).toEqual([]);
  });

  it.each([
    ['no origin', {}],
    ['another site', { Origin: 'https://evil.example' }],
    ['a workspace of this installation', { Origin: 'https://ws-1.example.com' }],
    ['a cross-site request', { ...APP, 'Sec-Fetch-Site': 'cross-site' }],
  ])('refuses %s', async (_what, headers) => {
    expect((await ask(machine, 'docker', headers as Record<string, string>)).status).toBe(403);
    expect(updates()).toEqual([]);
  });

  it("refuses someone else's machine, also to a superadmin", async () => {
    confirm('user-2');
    state.user.role = 'superadmin';
    expect((await ask(machine)).status).toBe(404);
    expect(updates()).toEqual([]);
  });

  it.each(['macos', 'xcode', 'curl', 'docker; reboot', ['docker'], ''])(
    'refuses the tool %j',
    async (tool) => {
      expect((await ask(machine, tool as string)).status).toBe(400);
      expect(updates()).toEqual([]);
    }
  );

  it('refuses a tool that the machine cannot update, or did not name', async () => {
    for (const tools of [[{ ...DOCKER, canUpdate: false }], []]) {
      await collect(machine, tools);
      expect((await ask(machine)).status).toBe(409);
    }
    expect(updates()).toEqual([]);
  });

  it('runs one update at a time on a machine', async () => {
    const { body } = await ask(machine);
    for (const prepare of [async () => undefined, async () => start(machine, body.id)]) {
      await prepare();
      pass(1_000);
      confirm();
      expect((await ask(machine)).status).toBe(409);
    }
    await finish(machine, body.id, { status: 'failed', problem: 'held', packages: ['docker-ce'] });
    expect((await listed(machine)).toolUpdate).toMatchObject({
      problem: 'held',
      packages: ['docker-ce'],
    });
    pass(1_000);
    confirm();
    expect((await ask(machine)).status).toBe(202);
  });

  it('stops everything when the installation turns updates off', async () => {
    const { body } = await ask(machine);
    state.settings['machines.toolUpdatesEnabled'] = false;
    expect(await collect(machine)).toBeNull();
    expect(await start(machine, body.id)).toBe(409);
    expect((await listed(machine)).tools).toMatchObject([{ version: '27.3.1', canUpdate: false }]);
    pass(11 * MINUTE);
    confirm();
    expect((await ask(machine)).status).toBe(403);
    expect(updates()).toHaveLength(1);
  });

  it('does not start a request that the machine collected before updates were turned off', async () => {
    const { body } = await ask(machine);
    expect(await collect(machine)).not.toBeNull();
    state.settings['machines.toolUpdatesEnabled'] = false;
    expect(await start(machine, body.id)).toBe(409);
    // Nor when they are turned on again before the request runs out.
    state.settings['machines.toolUpdatesEnabled'] = true;
    expect(await collect(machine)).toBeNull();
    expect(await start(machine, body.id)).toBe(409);
  });

  it('lets an update go on that began before updates were turned off', async () => {
    const { body } = await ask(machine);
    expect(await start(machine, body.id)).toBe(200);
    state.settings['machines.toolUpdatesEnabled'] = false;
    expect(await start(machine, body.id)).toBe(409);
    expect(await finish(machine, body.id, { status: 'succeeded' })).toBe(200);
  });

  it('sees at once that updates were turned off', async () => {
    const { body } = await ask(machine);
    expect(await collect(machine)).not.toBeNull();
    // Another instance of SAM wrote it, so nothing here knows that what it remembers is old.
    sqlite.exec(`
      INSERT INTO platform_settings (key, value, updated_by, updated_at)
      VALUES ('machines.toolUpdatesEnabled', 'false', 'user-2', 0)`);
    expect(await start(machine, body.id)).toBe(409);
  });

  it('does not run a request again that was taken back by turning updates off', async () => {
    const { body } = await ask(machine);
    state.settings['machines.toolUpdatesEnabled'] = false;
    await collect(machine);
    state.settings['machines.toolUpdatesEnabled'] = true;
    expect(await collect(machine)).toBeNull();
    expect(await start(machine, body.id)).toBe(409);
    expect((await listed(machine)).toolUpdate.status).toBe('expired');
  });
});

describe('a machine and its update', () => {
  it('does not get a request that is too old', async () => {
    const { body } = await ask(machine);
    pass(10 * MINUTE);
    expect(await collect(machine)).toBeNull();
    expect(await start(machine, body.id)).toBe(409);
    expect((await listed(machine)).toolUpdate.status).toBe('expired');
    // It blocks nothing.
    confirm();
    expect((await ask(machine)).status).toBe(202);
    expect(updates().map((row) => row.status)).toEqual(['expired', 'requested']);
  });

  it('takes a request once', async () => {
    const { body } = await ask(machine);
    expect(await start(machine, body.id)).toBe(200);
    expect(await start(machine, body.id)).toBe(409);
    await finish(machine, body.id, { status: 'succeeded' });
    expect(await start(machine, body.id)).toBe(409);
    expect(await collect(machine)).toBeNull();
  });

  it('can only touch its own', async () => {
    const other = await join('Cellar');
    const { body } = await ask(machine);
    expect(await collect(other)).toBeNull();
    expect(await start(other, body.id)).toBe(409);
    expect(await finish(other, body.id, { status: 'failed' })).toBe(409);
    // Its own key does not open another machine's address, and no key opens nothing.
    const mixed = { id: machine.id, key: other.key };
    expect(await start(mixed, body.id)).toBe(401);
    expect(await finish(mixed, body.id, { status: 'failed' })).toBe(401);
    expect(await start({ id: machine.id, key: '' }, body.id)).toBe(401);
    expect(updates()[0]).toMatchObject({ status: 'requested' });
    expect(await start(machine, body.id)).toBe(200);
  });

  it('may repeat how it ended, and cannot change it', async () => {
    const { body } = await ask(machine);
    // A success needs a start; a failure may come before one.
    expect(await finish(machine, body.id, { status: 'succeeded' })).toBe(409);
    await start(machine, body.id);
    expect(await finish(machine, body.id, { status: 'succeeded', toVersion: '29.1.2' })).toBe(200);
    expect(await finish(machine, body.id, { status: 'succeeded', toVersion: '1' })).toBe(200);
    expect(await finish(machine, body.id, { status: 'failed' })).toBe(409);
    expect(updates()[0]).toMatchObject({ status: 'succeeded', to_version: '29.1.2' });
  });

  it('counts as lost after two silent hours, and may still answer', async () => {
    const { body } = await ask(machine);
    await start(machine, body.id);
    pass(120 * MINUTE);
    expect((await listed(machine)).toolUpdate.status).toBe('lost');
    confirm();
    expect((await ask(machine)).status).toBe(202);
    expect(await finish(machine, body.id, { status: 'succeeded' })).toBe(200);
    expect(updates().map((row) => row.status)).toEqual(['succeeded', 'requested']);
  });

  it('is not hidden by a later request that ran out', async () => {
    const { body } = await ask(machine);
    await start(machine, body.id);
    pass(120 * MINUTE);
    confirm();
    const later = await ask(machine);
    const shown = async () => {
      const { id, status } = (await listed(machine)).toolUpdate;
      return [id, status];
    };
    expect(await shown()).toEqual([later.body.id, 'requested']);
    // The machine is still busy with the first one, so it does not take the second.
    pass(10 * MINUTE);
    expect(await shown()).toEqual([body.id, 'lost']);
    await finish(machine, body.id, { status: 'succeeded' });
    expect(await shown()).toEqual([body.id, 'succeeded']);
    confirm();
    const next = await ask(machine);
    expect(await shown()).toEqual([next.body.id, 'requested']);
  });

  it.each([
    { status: 'done' },
    { status: 'failed', problem: '<b>x</b>' },
    { status: 'failed', packages: ['a b'] },
    { status: 'failed', packages: Array.from({ length: 11 }, () => 'a') },
    { status: 'succeeded', toVersion: '$(reboot)' },
  ])('cannot answer %j', async (result) => {
    const { body } = await ask(machine);
    await start(machine, body.id);
    expect(await finish(machine, body.id, result)).toBe(400);
  });

  it.each([
    ['text', 'docker'],
    ['markup in a version', [{ ...DOCKER, version: '<script>' }]],
    ['a hundred tools', Array.from({ length: 100 }, () => DOCKER)],
    ['an invalid Apple check status', [{ ...DOCKER, checkStatus: 'secret' }]],
    ['an invalid FileVault state', [{ ...DOCKER, fileVault: 'private' }]],
    [
      'too many OS offers',
      [{ ...DOCKER, osUpdates: Array.from({ length: 21 }, () => ({ version: '27.3' })) }],
    ],
    ['a negative download size', [{ ...DOCKER, osUpdates: [{ version: '27.3', sizeKB: -1 }] }]],
    [
      'an invalid restart flag',
      [{ ...DOCKER, osUpdates: [{ version: '27.3', restartRequired: 'yes' }] }],
    ],
  ])('keeps its token and its last report when it reports %s', async (_what, tools) => {
    await collect(machine, tools);
    expect((await listed(machine)).tools).toMatchObject([{ id: 'docker', version: '27.3.1' }]);
  });

  it('still gets its token when the update cannot be read', async () => {
    sqlite.exec('DROP TABLE machine_tool_updates');
    expect(await collect(machine)).toBeNull();
  });

  it('says how it ended together with the versions it has now', async () => {
    const { body } = await ask(machine);
    await start(machine, body.id);
    const tools = [{ ...DOCKER, version: '29.1.2', latest: undefined }];
    expect(await finish(machine, body.id, { status: 'succeeded', tools })).toBe(200);
    expect(await listed(machine)).toMatchObject({
      tools: [{ version: '29.1.2', latest: null, old: false }],
      toolUpdate: { status: 'succeeded' },
    });
    // An odd report does not keep the result from arriving.
    pass(1_000);
    confirm();
    const next = await ask(machine);
    await start(machine, next.body.id);
    expect(await finish(machine, next.body.id, { status: 'current', tools: 'x' })).toBe(200);
  });

  it('leaves a record of its updates when it is removed', async () => {
    await ask(machine);
    await endOpenToolUpdates(env, machine.id);
    sqlite.prepare('DELETE FROM nodes WHERE id = ?').run(machine.id);
    expect(updates()).toMatchObject([
      { node_id: null, machine_name: 'Attic', tool: 'docker', status: 'expired' },
    ]);
  });
});

describe('switching the Docker of a Mac', () => {
  const docker = (state: 'on' | 'off') => ({
    id: 'docker',
    version: 'unknown',
    canUpdate: false,
    switch: state,
  });
  let mac: Joined;
  beforeEach(async () => {
    mac = await join('Mac', [docker('off')]);
  });

  it('goes from off to on and back, and tells the owner by email each time', async () => {
    for (const [now, next] of [
      ['off', 'on'],
      ['on', 'off'],
    ] as const) {
      expect((await listed(mac)).tools).toMatchObject([{ id: 'docker', switch: now, old: false }]);
      pass(1_000);
      confirm();
      const { status, body } = await ask(mac, `docker-${next}`);
      expect(status).toBe(202);
      expect(await collect(mac)).toEqual({ id: body.id, tool: `docker-${next}` });
      expect(await start(mac, body.id)).toBe(200);
      const result = { status: 'succeeded', tools: [docker(next)] };
      expect(await finish(mac, body.id, result)).toBe(200);
      expect(await listed(mac)).toMatchObject({
        tools: [{ switch: next }],
        toolUpdate: { tool: `docker-${next}`, status: 'succeeded', fromVersion: null },
      });
      expect(emails.at(-1)!.subject).toContain(`switching Docker ${next}`);
      expect(emails.at(-1)!.text).toContain('For your machine "Mac"');
    }
    expect(emails).toHaveLength(2);
  });

  it('refuses what the machine cannot do now', async () => {
    const refused = async (at: Joined, ...actions: string[]) => {
      for (const action of actions) expect((await ask(at, action)).status, action).toBe(409);
    };
    await refused(mac, 'docker', 'docker-off');
    await collect(mac, [docker('on')]);
    await refused(mac, 'docker', 'docker-on');
    // Whatever a machine claims: SAM's own Docker of a Mac is switched, never updated from here.
    await collect(mac, [{ ...docker('on'), canUpdate: true }]);
    await refused(mac, 'docker');
    // Linux has the owner's Docker, and an earlier version of SAM on a Mac says nothing about it.
    await refused(machine, 'docker-on', 'docker-off');
    await collect(mac, [{ id: 'macos', version: '26.7.4', canUpdate: false }]);
    await refused(mac, 'docker-on', 'docker-off');
    expect(updates()).toEqual([]);
    // Control: the same confirmation counts for what it can do.
    await collect(mac, [docker('off')]);
    expect((await ask(mac, 'docker-on')).status).toBe(202);
  });

  it('needs a second factor that was just used, and the setting that allows it', async () => {
    signIn('user-1', null);
    expect((await ask(mac, 'docker-on')).status).toBe(403);
    signIn('user-1', { method: 'totp', secondsAgo: 121 });
    expect((await ask(mac, 'docker-on')).status).toBe(403);
    confirm();
    state.settings['machines.toolUpdatesEnabled'] = false;
    expect((await ask(mac, 'docker-on')).status).toBe(403);
    // The page still says how it is, beside the command for the Mac.
    expect((await listed(mac)).tools).toMatchObject([{ switch: 'off' }]);
    expect(updates()).toEqual([]);
  });
});

describe('what a machine says about its tools', () => {
  it('round-trips read-only Mac observations and refuses Apple update requests', async () => {
    const tools = [
      {
        id: 'macos',
        version: '26.7.4',
        canUpdate: false,
        checkStatus: 'available',
        fileVault: 'on',
        osUpdates: [
          { version: '27.3', restartRequired: true, sizeKB: 9000000 },
          { version: '26.7.5' },
        ],
      },
      {
        id: 'xcode',
        version: 'unknown',
        canUpdate: false,
        checkStatus: 'available',
        latest: '27.3',
        minimumOS: '26.6',
        selection: 'command_line_tools',
      },
    ];
    const mac = await join('Test Mac', tools);
    expect((await listed(mac)).tools).toMatchObject(tools);
    const stored = sqlite
      .prepare('SELECT tools_json FROM machine_enrollments WHERE node_id = ?')
      .get(mac.id);
    await collect(mac, tools);
    expect(
      sqlite.prepare('SELECT tools_json FROM machine_enrollments WHERE node_id = ?').get(mac.id)
    ).toEqual(stored);
    const reportJSON = (stored as { tools_json: string }).tools_json;
    const prepare = vi.spyOn(env.DATABASE, 'prepare');
    await recordMachineTools(env, { nodeId: mac.id, tools: reportJSON }, tools);
    expect(prepare).not.toHaveBeenCalled();
    prepare.mockRestore();
    // No volatile timestamps travel in the report.
    expect(JSON.stringify((await listed(mac)).tools)).not.toContain('checkedAt');
    confirm();
    expect((await ask(mac, 'macos')).status).toBe(400);
    confirm();
    expect((await ask(mac, 'xcode')).status).toBe(400);
  });

  it.each([
    ['a version its makers dropped', { ...DOCKER, version: '28.5.0' }, true],
    ['a supported version', { ...DOCKER, version: '29.0.0' }, false],
    ['the version of Ubuntu, which Ubuntu repairs', { ...DOCKER, source: 'distribution' }, false],
    ['a tool SAM does not know', { id: 'other', version: '1', canUpdate: true }, false],
  ])('marks %s', async (_what, tool, old) => {
    await collect(machine, [tool]);
    expect((await listed(machine)).tools[0].old).toBe(old);
  });

  it('never offers a tool that is not on the list of this installation', async () => {
    await collect(machine, [{ id: 'xcode', version: '26.1', canUpdate: true }]);
    expect((await listed(machine)).tools).toMatchObject([{ id: 'xcode', canUpdate: false }]);
  });

  it('is unknown for a machine that has not said it, or whose stored value is damaged', async () => {
    for (const stored of [null, '{', '[{"id":1}]']) {
      sqlite.prepare('UPDATE machine_enrollments SET tools_json = ?').run(stored);
      expect((await listed(machine)).tools).toBeNull();
    }
  });
});
