/**
 * Silent deployment servers (token-flow review item 7), on a real SQL engine (`.claude/rules/28`).
 * The sweep is driven the way the cron drives it, tick after tick with an advancing clock, and
 * the owner's item is read back through the real inbox list. Only the notification DO is a stub.
 */
import { listInbox, type OperationContext } from '@simple-agent-manager/operations';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { platformErrors } from '../../../src/db/observability-schema';
import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { createOperationPorts } from '../../../src/operation-ports';
import {
  type DeploymentServerSilenceSettings,
  runDeploymentServerSilenceSweep,
} from '../../../src/scheduled/deployment-server-silence';
import { buildDeploymentEnvironmentResponse } from '../../../src/services/deployment-environment-summary';
import {
  applySqliteMigration,
  createAllSchemaTables,
  createSchemaTables,
  createSqliteD1,
} from '../../helpers/sqlite-d1';

const MIN = 60_000;
const P1 = 'proj-1';
const P2 = 'proj-2';
const T0 = Date.parse('2026-12-27T12:00:00.000Z');
const SETTINGS: DeploymentServerSilenceSettings = {
  deploymentSilenceRaiseAfterMinutes: 30,
  deploymentSilenceFlapHours: 6,
  deploymentSilenceScanCap: 25,
  deploymentSilenceRaisesPerTick: 2,
  deploymentSilenceDeliveryRetries: 3,
};

let sqlite: Database.Database;
let obs: Database.Database;
let env: Env;
const createNotification = vi.fn();

const iso = (ms: number) => new Date(ms).toISOString();

function insert(db: Database.Database, table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`
  ).run(...Object.values(row));
}

function server(id: string, extra: Record<string, unknown> = {}) {
  insert(sqlite, 'nodes', {
    id,
    user_id: 'owner',
    name: id,
    status: 'running',
    node_role: 'deployment',
    node_class: 'managed',
    runtime: 'vm',
    cloud_provider: 'hetzner',
    health_status: 'healthy',
    heartbeat_stale_after_seconds: 300,
    last_heartbeat_at: iso(T0),
    created_at: iso(T0 - 600 * MIN),
    updated_at: iso(T0),
    ...extra,
  });
}

function environment(id: string, nodeId: string, projectId = P1, name = `app-${id}`) {
  insert(sqlite, 'deployment_environments', {
    id,
    project_id: projectId,
    name,
    status: 'active',
    node_id: nodeId,
    created_at: iso(T0 - 600 * MIN),
    updated_at: iso(T0 - 600 * MIN),
  });
}

/** One cron tick at `minutes` after T0. */
function tick(minutes: number, settings = SETTINGS) {
  return runDeploymentServerSilenceSweep(env, new Date(T0 + minutes * MIN), settings);
}

function heartbeat(nodeId: string, minutes: number) {
  sqlite
    .prepare('UPDATE nodes SET last_heartbeat_at = ? WHERE id = ?')
    .run(iso(T0 + minutes * MIN), nodeId);
}

function events(nodeId: string) {
  return sqlite
    .prepare(
      'SELECT event, reason, episode_started_at FROM node_health_events WHERE node_id = ? ORDER BY created_at, rowid'
    )
    .all(nodeId) as Array<{ event: string; reason: string; episode_started_at: string }>;
}

function warnings() {
  return obs
    .prepare('SELECT message, level, node_id FROM platform_errors ORDER BY rowid')
    .all() as Array<{ message: string; level: string; node_id: string }>;
}

function serverItems(projectId = P1) {
  return sqlite
    .prepare(
      `SELECT * FROM asks WHERE kind = 'error' AND project_id = ? AND (dedupe_key LIKE 'error:server:%' OR answer_json IS NOT NULL) ORDER BY created_at`
    )
    .all(projectId) as Array<Record<string, unknown>>;
}

function ctx(userId: string): OperationContext {
  return {
    env,
    ports: createOperationPorts(env),
    actor: { userId, via: 'web', scopes: new Set(['sam.read', 'sam.write']) },
    requestId: 'test',
  };
}

beforeEach(() => {
  createNotification.mockReset().mockResolvedValue({ id: 'n-1' });
  sqlite = new Database(':memory:');
  obs = new Database(':memory:');
  createAllSchemaTables(sqlite, schema);
  // The shipped migrations, not the drizzle mirror: the unique episode index and the partial
  // error-key index are what make the sweep idempotent.
  sqlite.exec('DROP TABLE asks');
  sqlite.exec('DROP TABLE node_health_events');
  for (const file of [
    '0172_node_health_events.sql',
    '0245_asks.sql',
    '0247_asks_questions.sql',
    '0248_asks_system_errors.sql',
  ])
    applySqliteMigration(sqlite, new URL(`../../../src/db/migrations/${file}`, import.meta.url));
  createSchemaTables(obs, [platformErrors]);
  for (const id of ['owner', 'other'])
    insert(sqlite, 'users', {
      id,
      email: `${id}@x.test`,
      name: id,
      role: 'user',
      status: 'active',
    });
  insert(sqlite, 'projects', { id: P1, user_id: 'owner', name: 'One', repository: 'o/one' });
  insert(sqlite, 'projects', { id: P2, user_id: 'owner', name: 'Two', repository: 'o/two' });
  for (const project of [P1, P2])
    insert(sqlite, 'project_members', {
      project_id: project,
      user_id: 'owner',
      role: 'owner',
      status: 'active',
    });
  env = {
    DATABASE: createSqliteD1(sqlite),
    OBSERVABILITY_DATABASE: createSqliteD1(obs),
    BASE_DOMAIN: 'example.test',
    NOTIFICATION: {
      idFromName: (name: string) => name,
      get: () => ({
        createNotification,
        claimNotificationDeduplication: vi.fn().mockResolvedValue(true),
      }),
    },
  } as unknown as Env;
});

afterEach(() => {
  vi.restoreAllMocks();
  sqlite.close();
  obs.close();
});

describe('a deployment server that stops reporting', () => {
  it('is recorded once per episode, raised once after sustained silence, and the item closes when it reports again', async () => {
    server('srv-1');
    environment('env-1', 'srv-1');

    // Healthy: nothing recorded (liveness of the scan is asserted by the counts below).
    expect(await tick(2)).toMatchObject({ scanned: 0, raised: 0 });

    // Silent past the 5-minute stale bound: recorded, not raised.
    expect(await tick(10)).toMatchObject({ scanned: 1, recorded: 1, raised: 0 });
    // A second sweep of the same episode records nothing new.
    expect(await tick(15)).toMatchObject({ scanned: 1, recorded: 0, raised: 0 });
    expect(events('srv-1')).toEqual([
      {
        event: 'silent',
        reason: 'deployment_server_stopped_reporting',
        episode_started_at: iso(T0),
      },
    ]);
    expect(warnings()).toHaveLength(0);
    expect(serverItems()).toHaveLength(0);

    // Sustained: raised exactly once, with one warning and one owner item.
    expect(await tick(30)).toMatchObject({ raised: 1 });
    expect(await tick(35)).toMatchObject({ raised: 0 });
    expect(await tick(240)).toMatchObject({ raised: 0 });
    expect(warnings()).toEqual([
      { message: 'Deployment server stopped reporting', level: 'warn', node_id: 'srv-1' },
    ]);
    const page = await listInbox(ctx('owner'), { projectId: P1 });
    expect(page.items).toHaveLength(1);
    const item = page.items[0]!;
    expect(item.kind).toBe('error');
    expect(item.title).toContain('stopped checking in');
    expect(item.title).toContain('app-env-1');
    expect(item.body).toContain('may still be serving');
    expect(item.body).toContain('has not stopped, restarted, redeployed or deleted anything');
    expect(item.links).toEqual([
      {
        kind: 'url',
        id: 'https://app.example.test/projects/proj-1/deployments/env-1',
        label: 'app-env-1',
      },
    ]);
    expect(createNotification).toHaveBeenCalled();

    // The server and its app are untouched: report only.
    const node = sqlite
      .prepare('SELECT status, health_status, last_heartbeat_at FROM nodes WHERE id = ?')
      .get('srv-1');
    expect(node).toEqual({
      status: 'running',
      health_status: 'healthy',
      last_heartbeat_at: iso(T0),
    });
    expect(
      sqlite
        .prepare('SELECT status, node_id FROM deployment_environments WHERE id = ?')
        .get('env-1')
    ).toEqual({ status: 'active', node_id: 'srv-1' });

    // Reports again: the item closes as recovered and the key is released.
    heartbeat('srv-1', 241);
    expect(await tick(242)).toMatchObject({ scanned: 0, closed: 1 });
    expect((await listInbox(ctx('owner'), { projectId: P1 })).items).toHaveLength(0);
    const closed = sqlite
      .prepare(`SELECT status, dedupe_key, answer_json FROM asks WHERE kind = 'error'`)
      .get() as Record<string, unknown>;
    expect(closed).toMatchObject({ status: 'done', dedupe_key: null });
    expect(JSON.parse(String(closed.answer_json))).toEqual({ resolution: 'recovered' });
  });

  it('raises an episode once when two sweeps overlap', async () => {
    server('srv-race');
    environment('env-race', 'srv-race');
    await tick(10);
    const [a, b] = await Promise.all([tick(30), tick(30)]);

    expect(a.raised + b.raised).toBe(1);
    expect(warnings()).toHaveLength(1);
    expect((await listInbox(ctx('owner'), { projectId: P1 })).items).toHaveLength(1);
  });

  it('raises nothing for a short blip such as a control-plane deploy', async () => {
    server('srv-blip');
    environment('env-blip', 'srv-blip');
    for (const minute of [10, 15, 20, 25]) await tick(minute);
    heartbeat('srv-blip', 27);
    await tick(30);
    await tick(31);

    expect(events('srv-blip').map((e) => e.event)).toEqual(['silent']);
    expect(warnings()).toHaveLength(0);
    expect(serverItems()).toHaveLength(0);
  });

  it('needs two sweeps: a server first seen past the wait is raised on the next tick, not this one', async () => {
    server('srv-late', { last_heartbeat_at: iso(T0 - 120 * MIN) });
    environment('env-late', 'srv-late');

    expect(await tick(0)).toMatchObject({ recorded: 1, raised: 0 });
    expect(await tick(5)).toMatchObject({ raised: 1 });
  });

  it('waits at least three of the server’s own stale bounds, whatever the setting says', async () => {
    server('srv-slow', { heartbeat_stale_after_seconds: 1_200 });
    environment('env-slow', 'srv-slow');
    await tick(25);
    expect(await tick(35)).toMatchObject({ raised: 0 });
    expect(await tick(60)).toMatchObject({ raised: 1 });
  });

  it('tells a server that never reported apart from one that stopped', async () => {
    server('srv-new', { last_heartbeat_at: null, created_at: iso(T0) });
    environment('env-new', 'srv-new');
    await tick(10);
    await tick(40);

    expect(events('srv-new')).toEqual([
      { event: 'silent', reason: 'deployment_server_never_reported', episode_started_at: iso(T0) },
      { event: 'raised', reason: 'deployment_server_never_reported', episode_started_at: iso(T0) },
      {
        event: 'owners_told',
        reason: 'deployment_server_never_reported',
        episode_started_at: iso(T0),
      },
      { event: 'warned', reason: 'deployment_server_never_reported', episode_started_at: iso(T0) },
    ]);
    expect(warnings()[0]?.message).toBe('Deployment server never reported after it was created');
    expect((await listInbox(ctx('owner'), { projectId: P1 })).items[0]?.title).toContain(
      'never checked in'
    );
  });

  it('rate-limits a flapping server: a new episode inside the flap window is not raised again', async () => {
    server('srv-flap');
    environment('env-flap', 'srv-flap');
    await tick(10);
    expect(await tick(30)).toMatchObject({ raised: 1 });
    heartbeat('srv-flap', 50);
    expect(await tick(51)).toMatchObject({ closed: 1 });

    // Second episode, inside six hours of the first raise: recorded, held.
    await tick(60);
    expect(await tick(100)).toMatchObject({ raised: 0, flapHeld: 1 });
    expect(warnings()).toHaveLength(1);

    // Past the window it is raised once more.
    expect(await tick(6 * 60 + 31)).toMatchObject({ raised: 1 });
    expect(warnings()).toHaveLength(2);
  });

  it('caps raises per tick and discloses what the scan left for later', async () => {
    for (let i = 0; i < 5; i++) {
      server(`srv-${i}`, { last_heartbeat_at: iso(T0 - i * MIN) });
      environment(`env-${i}`, `srv-${i}`);
    }
    const settings = { ...SETTINGS, deploymentSilenceScanCap: 4 };
    expect(await tick(10, settings)).toMatchObject({ scanned: 4, leftOver: 1, recorded: 4 });
    // Longest silent first.
    expect(events('srv-4')).toHaveLength(1);
    expect(events('srv-0')).toHaveLength(0);

    expect(await tick(40, settings)).toMatchObject({ raised: 2, raiseDeferred: 2 });
    expect(warnings().map((w) => w.node_id)).toEqual(['srv-4', 'srv-3']);
    expect(await tick(45, settings)).toMatchObject({ raised: 2, raiseDeferred: 0 });

    // Raised servers leave the scan, so the one the cap left out is reached and raised too.
    expect(events('srv-0')).toHaveLength(1);
    expect(await tick(50, settings)).toMatchObject({ scanned: 1, leftOver: 0, raised: 1 });
    expect(warnings().map((w) => w.node_id)).toEqual(['srv-4', 'srv-3', 'srv-2', 'srv-1', 'srv-0']);
  });

  it('files one item per project the server hosts, and closes it when the environment moves', async () => {
    server('srv-shared');
    environment('env-a', 'srv-shared', P1);
    environment('env-b', 'srv-shared', P2);
    await tick(10);
    await tick(30);
    expect((await listInbox(ctx('owner'), { projectId: P1 })).items).toHaveLength(1);
    expect((await listInbox(ctx('owner'), { projectId: P2 })).items).toHaveLength(1);

    sqlite.prepare(`UPDATE deployment_environments SET node_id = NULL WHERE id = 'env-b'`).run();
    expect(await tick(35)).toMatchObject({ closed: 1 });
    expect((await listInbox(ctx('owner'), { projectId: P1 })).items).toHaveLength(1);
    expect((await listInbox(ctx('owner'), { projectId: P2 })).items).toHaveLength(0);

    // The server is deleted: the last item closes too.
    sqlite.prepare(`UPDATE nodes SET status = 'deleted' WHERE id = 'srv-shared'`).run();
    expect(await tick(40)).toMatchObject({ closed: 1 });
    expect((await listInbox(ctx('owner'), { projectId: P1 })).items).toHaveLength(0);
  });

  it('ignores workspace nodes, stopped servers and Instant containers', async () => {
    server('ws-node', { node_role: 'workspace' });
    server('srv-stopped', { status: 'stopped' });
    server('srv-container', { runtime: 'cf-container' });
    await tick(10);
    expect(await tick(60)).toMatchObject({ scanned: 0, raised: 0 });
    expect(warnings()).toHaveLength(0);
  });

  it('keeps closing items when the raise half fails, then reports the step as failed', async () => {
    server('srv-1');
    environment('env-1', 'srv-1');
    await tick(10);
    await tick(30);
    heartbeat('srv-1', 40);
    sqlite.exec('DROP TABLE node_health_events');
    // The cron's step isolation must see a failure, not a tick that found nothing.
    await expect(tick(41)).rejects.toThrow(/node_health_events/);
    expect((await listInbox(ctx('owner'), { projectId: P1 })).items).toHaveLength(0);
  });

  it('claims nothing when reading what a raise needs fails, so the next tick raises it', async () => {
    server('srv-retry');
    environment('env-retry', 'srv-retry');
    await tick(10);
    sqlite.exec('ALTER TABLE deployment_environments RENAME TO hidden_environments');
    await expect(tick(30)).rejects.toThrow();
    expect(events('srv-retry').map((e) => e.event)).toEqual(['silent']);
    sqlite.exec('ALTER TABLE hidden_environments RENAME TO deployment_environments');

    expect(await tick(35)).toMatchObject({ raised: 1 });
    expect(warnings()).toHaveLength(1);
    expect((await listInbox(ctx('owner'), { projectId: P1 })).items).toHaveLength(1);
  });

  it('asks the project’s owner when the server’s owner can no longer be asked', async () => {
    // 'other' owns the server but is not a member of the project, so the inbox refuses them.
    server('srv-orphan', { user_id: 'other' });
    environment('env-orphan', 'srv-orphan');
    await tick(10);
    expect(await tick(30)).toMatchObject({ raised: 1 });

    expect((await listInbox(ctx('owner'), { projectId: P1 })).items).toHaveLength(1);
    const context = JSON.parse(
      String(
        (obs.prepare('SELECT context FROM platform_errors').get() as { context: string }).context
      )
    );
    expect(context).toMatchObject({ ownerItemsFiled: 1, ownerItemsNotFiled: 0 });
  });

  it('still raises the operator warning, saying so, when no owner can be asked', async () => {
    server('srv-nobody', { user_id: 'other' });
    environment('env-nobody', 'srv-nobody');
    sqlite.prepare(`UPDATE project_members SET status = 'removed' WHERE project_id = ?`).run(P1);
    await tick(10);
    expect(await tick(30)).toMatchObject({ raised: 1 });

    expect(serverItems()).toHaveLength(0);
    const context = JSON.parse(
      String(
        (obs.prepare('SELECT context FROM platform_errors').get() as { context: string }).context
      )
    );
    expect(context).toMatchObject({ ownerItemsFiled: 0, ownerItemsNotFiled: 1 });
  });

  it('keeps an item for a server hosting many environments within the inbox link limit', async () => {
    server('srv-many');
    for (let i = 0; i < 25; i++) environment(`env-many-${i}`, 'srv-many');
    await tick(10);
    expect(await tick(30)).toMatchObject({ raised: 1 });

    const items = (await listInbox(ctx('owner'), { projectId: P1 })).items;
    expect(items).toHaveLength(1);
    expect(items[0]!.links).toHaveLength(20);
    expect(items[0]!.title).toContain('and 23 more');
  });

  it('scans a flap-held server last, so it cannot keep another silent server out', async () => {
    const settings = { ...SETTINGS, deploymentSilenceScanCap: 1 };
    server('srv-flapping');
    environment('env-flapping', 'srv-flapping');
    await tick(10, settings);
    expect(await tick(30, settings)).toMatchObject({ raised: 1 });
    heartbeat('srv-flapping', 50);
    await tick(51, settings);

    // Goes quiet later than the flapping server's new episode began.
    server('srv-quiet', { last_heartbeat_at: iso(T0 + 55 * MIN) });
    environment('env-quiet', 'srv-quiet');
    expect(await tick(70, settings)).toMatchObject({ scanned: 1, leftOver: 1 });
    expect(events('srv-quiet').map((e) => e.event)).toEqual(['silent']);
    expect(await tick(90, settings)).toMatchObject({ raised: 1 });
    expect(events('srv-quiet').map((e) => e.event)).toEqual([
      'silent',
      'raised',
      'owners_told',
      'warned',
    ]);
  });

  it('runs on the admin settings’ defaults when the cron passes none', async () => {
    server('srv-defaults');
    environment('env-defaults', 'srv-defaults');
    const at = (minutes: number) =>
      runDeploymentServerSilenceSweep(env, new Date(T0 + minutes * MIN));
    expect(await at(10)).toMatchObject({ recorded: 1, raised: 0 });
    // The default wait is 30 minutes of silence.
    expect(await at(29)).toMatchObject({ raised: 0 });
    expect(await at(31)).toMatchObject({ raised: 1 });
  });
});

describe('the deployment page', () => {
  it('derives a silent server’s health from its heartbeat instead of the stored value', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 20 * MIN);
    try {
      server('srv-page');
      environment('env-page', 'srv-page');
      const db = drizzle(env.DATABASE, { schema });
      const row = sqlite
        .prepare('SELECT * FROM deployment_environments WHERE id = ?')
        .get('env-page') as Record<string, unknown>;
      const [environmentRow] = await db
        .select()
        .from(schema.deploymentEnvironments)
        .where((await import('drizzle-orm')).eq(schema.deploymentEnvironments.id, String(row.id)));
      const response = await buildDeploymentEnvironmentResponse(db, env, environmentRow!);

      expect(response.node?.healthStatus).toBe('unhealthy');
      // Display only: the stored value placement reads is unchanged.
      expect(
        sqlite.prepare('SELECT health_status FROM nodes WHERE id = ?').get('srv-page')
      ).toEqual({ health_status: 'healthy' });

      heartbeat('srv-page', 19);
      const fresh = await buildDeploymentEnvironmentResponse(db, env, environmentRow!);
      expect(fresh.node?.healthStatus).toBe('healthy');
      expect(fresh.node).not.toHaveProperty('heartbeatStaleAfterSeconds');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a raise whose owner item or warning did not land', () => {
  // Filing fails while the close scan, which reads the same table, keeps working.
  const hideAsks = () =>
    sqlite.exec(
      "CREATE TRIGGER refuse_asks BEFORE INSERT ON asks BEGIN SELECT RAISE(ABORT, 'inbox down'); END"
    );
  const showAsks = () => sqlite.exec('DROP TRIGGER refuse_asks');
  const hideWarnings = () => obs.exec('ALTER TABLE platform_errors RENAME TO hidden_errors');
  const showWarnings = () => obs.exec('ALTER TABLE hidden_errors RENAME TO platform_errors');
  const eventNames = (nodeId: string) => events(nodeId).map((e) => e.event);

  beforeEach(() => {
    server('srv-1');
    environment('env-1', 'srv-1');
  });

  it('files the owner item on a later sweep after the first filing failed, without a second warning', async () => {
    await tick(10);
    hideAsks();
    expect(await tick(35)).toMatchObject({ raised: 1, retried: 0 });
    showAsks();
    expect(serverItems()).toHaveLength(0);
    expect(warnings()).toHaveLength(1);
    expect(eventNames('srv-1')).toEqual(['silent', 'raised', 'warned']);

    // Retries are spaced by the silence wait, so the next sweeps do nothing yet.
    expect(await tick(40)).toMatchObject({ retried: 0 });
    expect(await tick(66)).toMatchObject({ retried: 1, retryAbandoned: 0 });
    expect(serverItems()).toHaveLength(1);
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(warnings()).toHaveLength(1);
    expect(eventNames('srv-1')).toEqual(['silent', 'raised', 'warned', 'retry', 'owners_told']);

    // Delivered: nothing more is tried.
    expect(await tick(100)).toMatchObject({ retried: 0 });
  });

  it('writes the operator warning on a later sweep after it failed, without filing the owner again', async () => {
    await tick(10);
    hideWarnings();
    expect(await tick(35)).toMatchObject({ raised: 1 });
    showWarnings();
    expect(warnings()).toHaveLength(0);
    expect(serverItems()).toHaveLength(1);

    expect(await tick(66)).toMatchObject({ retried: 1 });
    expect(warnings()).toEqual([
      { message: 'Deployment server stopped reporting', level: 'warn', node_id: 'srv-1' },
    ]);
    expect(serverItems()).toHaveLength(1);
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(eventNames('srv-1')).toEqual(['silent', 'raised', 'owners_told', 'retry', 'warned']);
  });

  it('does not retry a raise that landed', async () => {
    await tick(10);
    await tick(35);
    expect(await tick(66)).toMatchObject({ retried: 0 });
    expect(await tick(200)).toMatchObject({ retried: 0 });
    expect(eventNames('srv-1')).toEqual(['silent', 'raised', 'owners_told', 'warned']);
  });

  it('stops after the configured retries and says so', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await tick(10);
    hideAsks();
    await tick(35);
    expect(await tick(66)).toMatchObject({ retried: 1, retryAbandoned: 0 });
    expect(await tick(97)).toMatchObject({ retried: 1, retryAbandoned: 0 });
    expect(await tick(128)).toMatchObject({ retried: 1, retryAbandoned: 1 });
    expect(await tick(160)).toMatchObject({ retried: 0 });
    expect(await tick(400)).toMatchObject({ retried: 0 });
    showAsks();
    expect(eventNames('srv-1').filter((e) => e === 'retry')).toHaveLength(3);
    expect(error.mock.calls.flat().join(' ')).toContain(
      'deployment_server_silence.delivery_abandoned'
    );
  });

  it('retries nothing when retries are turned off', async () => {
    const settings = { ...SETTINGS, deploymentSilenceDeliveryRetries: 0 };
    await tick(10, settings);
    hideAsks();
    await tick(35, settings);
    showAsks();
    expect(await tick(66, settings)).toMatchObject({ retried: 0 });
    expect(serverItems()).toHaveLength(0);
  });

  it('retries nothing once the server reports again', async () => {
    await tick(10);
    hideAsks();
    await tick(35);
    showAsks();
    heartbeat('srv-1', 64);
    expect(await tick(66)).toMatchObject({ retried: 0, scanned: 0 });
    expect(serverItems()).toHaveLength(0);
  });

  it('gives new raises the slots first; a retry waits for a free one', async () => {
    const settings = { ...SETTINGS, deploymentSilenceRaisesPerTick: 1 };
    await tick(10, settings);
    hideAsks();
    await tick(35, settings);
    showAsks();
    // A second server goes silent so that its raise falls on the retry's tick.
    server('srv-2', { last_heartbeat_at: iso(T0 + 30 * MIN) });
    environment('env-2', 'srv-2');
    await tick(40, settings);
    expect(await tick(66, settings)).toMatchObject({ raised: 1, retried: 0 });
    expect(await tick(67, settings)).toMatchObject({ raised: 0, retried: 1 });
    expect(serverItems()).toHaveLength(2);
  });
});
