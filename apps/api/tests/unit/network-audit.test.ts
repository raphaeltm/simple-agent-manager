import { describe, expect, it } from 'vitest';

import type { Env } from '../../src/env';
import { updateAdminSettings } from '../../src/services/admin-settings';
import { getNetworkAudit, storeNetworkAudit } from '../../src/services/network-audit';
import { createAdminSettingsEnv } from '../helpers/admin-settings-env';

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
  const { env: base } = createAdminSettingsEnv();
  const kv = new Map<string, string>();
  const expires: number[] = [];
  const env = {
    ...base,
    KV: {
      put: async (k: string, value: string, opts: { expiration: number }) => {
        expect(opts.expiration).toBeLessThanOrEqual(now / 1000 + 7 * 86400);
        expires.push(opts.expiration);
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
  return { env, kv, expires, base };
}
describe('project HTTPS observations', () => {
  it('honors larger batches and reduces both lists on a later cap change', async () => {
    const { env, base, kv } = fixture();
    const configure = (value: number) =>
      updateAdminSettings(base, {
        actorUserId: 'admin',
        changes: [{ name: 'operations.networkAuditMaxRows', value }],
      });
    const rows = Array.from({ length: 70 }, (_, i) => ({
      ...row,
      host: 'h' + i,
      firstSeen: now - i,
      lastSeen: now - i,
    }));
    const previews = rows.map((r, i) => ({
      source: 'DE',
      port: 4000 + i,
      requests: 1,
      lastSeen: r.lastSeen,
    }));
    const data = { truncated: false, rows, previews };
    await configure(80);
    await storeNetworkAudit(env, meta, data);
    const full = await getNetworkAudit(env, 'one');
    expect(full.rows).toHaveLength(70);
    expect(full.previews).toHaveLength(70);
    expect(full.truncated).toBe(false);
    await configure(2);
    const report = await getNetworkAudit(env, 'one');
    expect(report.rows.map((r) => r.host)).toEqual(['h0', 'h1']);
    expect(report.previews.map((r) => r.port)).toEqual([4000, 4001]);
    expect(report.truncated).toBe(true);
    expect((await getNetworkAudit(env, 'one', 'H67')).rows.map((r) => r.host)).toEqual(['h67']);
    expect((await getNetworkAudit(env, 'one', '4069')).previews.map((r) => r.port)).toEqual([4069]);
    expect(report.coverage).toContain('2 most recent');
    await storeNetworkAudit(env, { ...meta, chunkId: 'changed' }, data);
    const stored = JSON.parse([...kv.values()][1]!);
    expect(stored.rows).toHaveLength(2);
    expect(stored.previews).toHaveLength(2);
    expect(stored.truncated).toBe(true);
  });
  it('shortens visibility and expiry when an administrator reduces retention', async () => {
    const { env, expires, base } = fixture();
    const older = now - 2 * 86400000;
    await storeNetworkAudit(
      env,
      { ...meta, startedAt: older, endedAt: older },
      {
        truncated: false,
        rows: [{ ...row, firstSeen: older, lastSeen: older }],
      }
    );
    expect(expires).toEqual([Math.floor(older / 1000) + 7 * 86400]);
    expect((await getNetworkAudit(env, 'one')).rows).toHaveLength(1);
    await updateAdminSettings(base, {
      actorUserId: 'admin',
      changes: [{ name: 'operations.networkAuditRetentionDays', value: 1 }],
    });
    expect(await getNetworkAudit(env, 'one')).toMatchObject({
      retentionDays: 1,
      rows: [],
      coverage: expect.stringContaining('1 day '),
    });
    await storeNetworkAudit(env, meta, { truncated: false, rows: [row] });
    expect(expires[1]).toBe(Math.floor(now / 1000) + 86400);
  });
  it('records by default, scopes reads and discards malformed names and extra data', async () => {
    const { env, kv } = fixture();
    const batch = {
      truncated: false,
      rows: [
        { ...row, url: 'private' },
        { ...row, host: 'user@foo/path' },
      ],
    };
    await storeNetworkAudit(env, meta, batch);
    expect(kv.size).toBe(1);
    expect([...kv.values()].join('')).not.toMatch(/private|user@/);
    expect(await getNetworkAudit(env, 'two')).toMatchObject({ rows: [] });
    expect(await getNetworkAudit(env, 'one')).toMatchObject({
      truncated: true,
      rows: [{ ...row, sessionIds: ['chat'] }],
    });
  });
  it('selects the most recent uploads and destinations and discloses both caps', async () => {
    const { env } = fixture();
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
    const { env, kv } = fixture();
    const batch = {
      truncated: false,
      rows: [row],
      previews: [{ source: 'FR', port: 3000, requests: 3, lastSeen: now }],
    };
    for (const id of ['a', 'b', 'a', 'c'])
      await storeNetworkAudit(env, { ...meta, chunkId: id, sessionId: id }, batch);
    await expect(
      storeNetworkAudit(env, { ...meta, startedAt: 1, endedAt: 1 }, batch)
    ).rejects.toMatchObject({ statusCode: 410 });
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
