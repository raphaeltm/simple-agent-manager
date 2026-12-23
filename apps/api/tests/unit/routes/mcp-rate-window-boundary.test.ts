import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { McpRateCounter } from '../../../src/durable-objects/mcp-rate-counter';
import type { Env } from '../../../src/env';
import { RELIABILITY_STORAGE_ACTIVATION_KEY } from '../../../src/services/reliability-storage';
import {
  createJsonKv,
  createMcpApp,
  seedActiveMcpWorkspace,
  storeMcpToken,
} from '../../helpers/mcp-route';
import { createSqliteD1 } from '../../helpers/sqlite-d1';
import { createSqlStorage } from '../durable-objects/sql-storage-test-utils';

afterEach(() => vi.restoreAllMocks());

describe('MCP request crossing the quota window', () => {
  it.each(['initialize', 'ping'])(
    'admits %s after the activation read crosses a boundary, but keeps current quota',
    async (method) => {
      const database = new Database(':memory:');
      const counterDatabase = new Database(':memory:');
      try {
        const owner = { taskId: 'task', projectId: 'project', userId: 'user', workspaceId: 'ws' };
        seedActiveMcpWorkspace(database, owner);
        database
          .prepare('INSERT INTO platform_settings (key, value) VALUES (?, ?)')
          .run(
            RELIABILITY_STORAGE_ACTIVATION_KEY,
            JSON.stringify({
              publishedAt: 0,
              rateCutoverAt: 60,
              bootLogCutoverAt: 60,
              windowSeconds: 60,
            })
          );
        const config = {
          DATABASE: createSqliteD1(database),
          KV: createJsonKv(),
          MCP_RATE_LIMIT: '2',
          REQUIRE_APPROVAL: 'false',
        } as unknown as Env;
        const setAlarm = vi.fn(async () => {});
        // Execute the production counter and SQL; only the runtime storage adapter is substituted.
        const counter = new McpRateCounter(
          {
            storage: {
              sql: createSqlStorage(counterDatabase),
              transactionSync: <T>(fn: () => T) => counterDatabase.transaction(fn)(),
              setAlarm,
            },
          } as unknown as DurableObjectState,
          config
        );
        config.MCP_RATE_COUNTER = {
          idFromName: vi.fn((identity) => identity),
          get: vi.fn(() => counter),
        } as unknown as DurableObjectNamespace<McpRateCounter>;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-22T01:50:59.400Z'));
        await storeMcpToken(config.KV, 'token', owner);
        const app = await createMcpApp();
        const request = (rpcMethod = method) =>
          app.request(
            '/mcp',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: rpcMethod }),
            },
            config
          );

        let entered!: () => void;
        let release!: () => void;
        const reading = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const session = config.DATABASE.withSession('first-primary');
        vi.spyOn(config.DATABASE, 'withSession').mockReturnValueOnce({
          ...session,
          prepare: (sql: string) => {
            const statement = session.prepare(sql);
            return {
              ...statement,
              bind: (...values: unknown[]) => {
                const bound = statement.bind(...values);
                return {
                  ...bound,
                  first: async () => {
                    entered();
                    await held;
                    return bound.first();
                  },
                };
              },
            } as D1PreparedStatement;
          },
        });
        const delayed = request();
        await reading;
        expect(counterDatabase.prepare('SELECT count(*) AS n FROM counters').get()).toEqual({
          n: 0,
        });
        clock.mockReturnValue(Date.parse('2026-12-22T01:51:00.027Z'));
        // A separate request spends one slot in N+1 while the N request is held in D1.
        const current = await request('ping');
        expect(current.status).toBe(200);
        release();
        const allowed = await delayed;
        expect(allowed.status).toBe(200);
        expect(await allowed.json()).toMatchObject({ jsonrpc: '2.0', id: 1, result: {} });
        expect(allowed.headers.get('X-RateLimit-Reset')).toBe(
          current.headers.get('X-RateLimit-Reset')
        );
        expect(allowed.headers.get('X-RateLimit-Remaining')).toBe('0');
        expect(setAlarm).toHaveBeenLastCalledWith(Date.parse('2026-12-22T01:52:00Z'));
        const denied = await request('ping');
        expect(denied.status).toBe(429);
        expect(denied.headers.get('Retry-After')).toBe('60');
        expect(counterDatabase.prepare('SELECT count FROM counters').all()).toEqual([{ count: 2 }]);
      } finally {
        database.close();
        counterDatabase.close();
      }
    }
  );
});
