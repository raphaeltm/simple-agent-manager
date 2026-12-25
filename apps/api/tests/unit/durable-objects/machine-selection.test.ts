import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { noAvailableMachineError } from '../../../src/durable-objects/task-runner/machine-pool-error';
import { findAnsweringMachine } from '../../../src/durable-objects/task-runner/machine-selection';
import { createSqliteD1WithBindLimit } from '../../helpers/sqlite-d1';

let sqlite: Database.Database;
let answering: Set<string>;

vi.mock('../../../src/durable-objects/task-runner/node-selection', () => ({
  // The health filter is the one the real selector applies in SQL.
  findNodeWithCapacity: async () => {
    const row = sqlite
      .prepare(`SELECT id FROM nodes WHERE health_status != 'unhealthy' ORDER BY id`)
      .get() as { id: string } | undefined;
    return row ? { nodeId: row.id } : null;
  },
  verifyNodeAgentHealthy: async () => true,
}));

const context = () =>
  ({
    env: { DATABASE: createSqliteD1WithBindLimit(sqlite), BASE_DOMAIN: 'example.test' },
  }) as never;
const state = { taskId: 'task-1', stepResults: {}, config: {} } as never;
const health = (id: string) =>
  (sqlite.prepare('SELECT health_status AS h FROM nodes WHERE id = ?').get(id) as { h: string }).h;

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.exec(
    `CREATE TABLE nodes (id TEXT, health_status TEXT, node_class TEXT);
     INSERT INTO nodes VALUES ('a', 'healthy', 'user-owned'), ('b', 'healthy', 'user-owned');`
  );
  vi.stubGlobal('fetch', async (url: string | URL) => {
    const id = new URL(String(url)).hostname.split('.')[0] ?? '';
    return answering.has(id)
      ? new Response('{}')
      : new Response('error code: 1033', { status: 530 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  sqlite.close();
});

describe('a machine that was just switched off', () => {
  it('is passed over for the next one that answers', async () => {
    answering = new Set(['b']);
    const found = await findAnsweringMachine(state, context());
    expect(found.machine?.nodeId).toBe('b');
    expect([health('a'), health('b')]).toEqual(['unhealthy', 'healthy']);
  });

  it('is used when it answers', async () => {
    answering = new Set(['a', 'b']);
    expect((await findAnsweringMachine(state, context())).machine?.nodeId).toBe('a');
    expect(health('a')).toBe('healthy');
  });

  it('gives the person something to act on when none answers', async () => {
    answering = new Set();
    const found = await findAnsweringMachine(state, context());
    expect(found).toEqual({ machine: null, silent: true });
    expect(noAvailableMachineError(state, found.silent).message).toContain('did not answer');
  });
});
