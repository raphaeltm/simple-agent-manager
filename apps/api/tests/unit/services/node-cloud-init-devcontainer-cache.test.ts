import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { buildNodeCloudInit } from '../../../src/services/node-provisioning-cloud-init';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

let sqlite: Database.Database;

beforeEach(() => {
  sqlite = new Database(':memory:');
  createSchemaTables(sqlite, [schema.platformSettings]);
});

afterEach(() => sqlite.close());

/** The boot configuration a new VM really receives. */
async function bootConfig(env: Env): Promise<string> {
  return buildNodeCloudInit({
    env,
    node: { id: 'NODE1', userId: 'user-1' },
    runtimeIncarnationId: null,
    callbackToken: 'node-token',
    providerName: 'hetzner',
  });
}

describe('devcontainer cache on a new node', () => {
  it.each([
    ['nothing is set', undefined, undefined, 'false'],
    ['the deploy turned it on', 'true', undefined, 'true'],
    ['an admin turned it on', undefined, true, 'true'],
    ['an admin turned it off', 'true', false, 'false'],
  ])('%s', async (_name, fromDeploy, fromAdmin, expected) => {
    const env = {
      DATABASE: createSqliteD1(sqlite),
      BASE_DOMAIN: 'sam.example',
      DEVCONTAINER_CACHE_ENABLED: fromDeploy,
    } as unknown as Env;
    if (fromAdmin !== undefined) {
      sqlite
        .prepare('INSERT INTO platform_settings(key,value,updated_at) VALUES (?,?,?)')
        .run('devcontainerCache.enabled', JSON.stringify(fromAdmin), 'now');
    }
    expect(await bootConfig(env)).toContain(`Environment=DEVCONTAINER_CACHE_ENABLED=${expected}\n`);
  });
});
