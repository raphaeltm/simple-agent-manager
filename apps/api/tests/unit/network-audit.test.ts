import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/d1';
import { describe, expect, it } from 'vitest';

import { workspaces } from '../../src/db/schema';
import type { Env } from '../../src/env';
import {
  getNetworkAudit,
  storeNetworkAudit,
  workspacePreviewAudit,
} from '../../src/services/network-audit';
import { createSqliteD1 } from '../helpers/sqlite-d1';

const now = Date.now();
const row = {
  host: 'example.org',
  port: 443,
  connections: 2,
  sentBytes: 20,
  receivedBytes: 90,
  firstSeen: now - 50,
  lastSeen: now,
};
const meta = {
  projectId: 'one',
  workspaceId: 'ws',
  sessionId: 'chat',
  taskId: null,
  chunkId: 'first',
  startedAt: now - 100,
  endedAt: now,
};
function fixture() {
  const db = new Database(':memory:');
  db.exec(
    'CREATE TABLE project_runtime_env_vars (project_id TEXT, env_key TEXT, stored_value TEXT, is_secret INTEGER, expires_at INTEGER, updated_at TEXT)'
  );
  const kv = new Map<string, string>();
  const env = {
    DATABASE: createSqliteD1(db),
    KV: {
      put: async (k: string, value: string, opts: { expiration: number }) => {
        expect(opts.expiration).toBeLessThanOrEqual(now / 1000 + 7 * 86400);
        kv.set(k, value);
      },
      list: async ({ prefix, limit }: { prefix: string; limit: number }) => {
        const names = [...kv.keys()].filter((k) => k.startsWith(prefix)).sort();
        return {
          keys: names.slice(0, limit).map((name) => ({ name })),
          list_complete: names.length <= limit,
        };
      },
      get: async (keys: string[]) => new Map(keys.map((k) => [k, kv.get(k)])),
    },
  } as unknown as Env;
  const enable = () =>
    db.exec(
      "INSERT INTO project_runtime_env_vars VALUES ('one','SAM_NETWORK_AUDIT','1',0,null,'2020-01-01')"
    );
  return { env, kv, db, enable };
}
describe('project HTTPS observations', () => {
  it('correlates preview consent with each outer workspace in the real SQLite projection', async () => {
    const { db, env, enable } = fixture();
    enable();
    db.exec(
      "CREATE TABLE workspaces(id TEXT PRIMARY KEY,project_id TEXT); INSERT INTO workspaces VALUES ('a','two'),('b','one')"
    );
    const rows = await drizzle(env.DATABASE)
      .select({ id: workspaces.id, auditPreview: workspacePreviewAudit() })
      .from(workspaces)
      .orderBy(workspaces.id);
    expect(rows).toEqual([
      { id: 'a', auditPreview: 0 },
      { id: 'b', auditPreview: 1 },
    ]);
  });
  it('requires active non-secret opt-in, scopes reads and discards malformed names and extra data', async () => {
    const { env, kv, enable, db } = fixture();
    const batch = {
      truncated: false,
      rows: [
        { ...row, url: 'private' },
        { ...row, host: 'user@foo/path' },
      ],
    };
    await storeNetworkAudit(env, meta, batch);
    expect(kv.size).toBe(0);
    enable();
    await storeNetworkAudit(env, meta, batch);
    expect(kv.size).toBe(1);
    expect([...kv.values()].join('')).not.toMatch(/private|user@/);
    expect(await getNetworkAudit(env, 'two')).toMatchObject({ enabled: false, rows: [] });
    expect(await getNetworkAudit(env, 'one')).toMatchObject({
      enabled: true,
      truncated: true,
      rows: [{ ...row, sessionIds: ['chat'] }],
    });
    db.prepare('UPDATE project_runtime_env_vars SET updated_at=?').run(new Date(now).toISOString());
    await storeNetworkAudit(env, { ...meta, chunkId: 'mixed' }, batch);
    expect(kv.size).toBe(1);
    db.exec("UPDATE project_runtime_env_vars SET is_secret=1,updated_at='2020-01-01'");
    await storeNetworkAudit(env, { ...meta, chunkId: 'late' }, batch);
    expect(kv.size).toBe(1);
  });
  it('selects the most recent uploads and destinations and discloses both caps', async () => {
    const { env, enable } = fixture();
    enable();
    for (let i = 0; i < 101; i++) {
      const at = now - i;
      await storeNetworkAudit(
        env,
        { ...meta, chunkId: String(i), endedAt: at },
        {
          truncated: false,
          rows: [{ ...row, host: 'host' + i, firstSeen: at, lastSeen: at }],
        }
      );
    }
    const result = await getNetworkAudit(env, 'one');
    expect(result.truncated).toBe(true);
    expect(result.rows).toHaveLength(64);
    expect(result.rows[0]?.host).toBe('host0');
    expect(result.rows.at(-1)?.host).toBe('host63');
  });

  it('counts retries once, merges sessions and isolates corrupt and expired uploads', async () => {
    const { env, kv, enable } = fixture();
    enable();
    const batch = {
      truncated: false,
      rows: [row],
      previews: [{ source: 'FR', port: 3000, requests: 3, lastSeen: now }],
    };
    for (const id of ['a', 'b', 'a', 'c'])
      await storeNetworkAudit(env, { ...meta, chunkId: id, sessionId: id }, batch);
    await storeNetworkAudit(env, { ...meta, endedAt: 1 }, batch);
    expect(kv.size).toBe(3);
    const keys = [...kv.keys()];
    kv.set(keys[1]!, 'bad');
    expect(await getNetworkAudit(env, 'one')).toMatchObject({
      truncated: true,
      rows: [{ connections: 4, sentBytes: 40, receivedBytes: 180 }],
      previews: [{ source: 'FR', port: 3000, requests: 6, lastSeen: now }],
    });
    for (const key of keys) kv.set(key, 'bad');
    expect((await getNetworkAudit(env, 'one')).rows).toEqual([]);
  });
});
