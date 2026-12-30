import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { markVmAgentContainerActiveWorkEnded } from '../../../src/services/vm-agent-container';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

describe('the end of a container chat’s work', () => {
  it.each([
    ['running', 'cf-container', 1],
    ['recovery', 'cf-container', 1],
    ['error', 'cf-container', 1],
    // A call would load the object of an ended chat again, which gives it an empty machine.
    ['stopped', 'cf-container', 0],
    ['deleted', 'cf-container', 0],
    ['running', 'vm', 0],
  ])('for a machine that is %s (%s) calls its object %i times', async (status, runtime, calls) => {
    const sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema);
    sqlite
      .prepare("INSERT INTO nodes (id, user_id, status, runtime) VALUES ('node', 'user', ?, ?)")
      .run(status, runtime);
    const markActiveWorkEnded = vi.fn().mockResolvedValue(undefined);
    const env = {
      CF_CONTAINER_ENABLED: 'true',
      DATABASE: createSqliteD1(sqlite),
      VM_AGENT_CONTAINER: { idFromName: (id: string) => id, get: () => ({ markActiveWorkEnded }) },
    } as unknown as Env;

    await markVmAgentContainerActiveWorkEnded(env, 'node', 'send_prompt_failed');

    expect(markActiveWorkEnded).toHaveBeenCalledTimes(calls);
    sqlite.close();
  });
});
