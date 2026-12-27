/**
 * Real RS256 signing keys and a real in-memory SQLite D1 carrying the full schema, for
 * tests that sign callback tokens and verify them through the production verifier
 * against stored rows (rule 28: a guard that is a SQL predicate needs a real engine).
 *
 * Call once at module or describe level: it registers the hooks, generating one key
 * pair per file and a fresh database per test. Read `sqlite` and `env` inside a test or
 * a later hook, never at module load.
 */
import Database from 'better-sqlite3';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach } from 'vitest';

import * as schema from '../../src/db/schema';
import type { Env } from '../../src/env';
import { createAllSchemaTables, createSqliteD1 } from './sqlite-d1';

export interface RealCallbackJwtEnv {
  readonly sqlite: Database.Database;
  readonly env: Env;
}

export function useRealCallbackJwtEnv(baseDomain = 'example.test'): RealCallbackJwtEnv {
  let keys: { privateKey: string; publicKey: string } | undefined;
  let current: { sqlite: Database.Database; env: Env } | undefined;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    keys = {
      privateKey: await exportPKCS8(pair.privateKey),
      publicKey: await exportSPKI(pair.publicKey),
    };
  });

  beforeEach(() => {
    if (!keys) throw new Error('signing keys were not generated');
    const sqlite = new Database(':memory:');
    createAllSchemaTables(sqlite, schema as unknown as Record<string, unknown>);
    const env = {
      DATABASE: createSqliteD1(sqlite),
      BASE_DOMAIN: baseDomain,
      JWT_PRIVATE_KEY: keys.privateKey,
      JWT_PUBLIC_KEY: keys.publicKey,
    } as unknown as Env;
    current = { sqlite, env };
  });

  afterEach(() => {
    current?.sqlite.close();
    current = undefined;
  });

  function active(): { sqlite: Database.Database; env: Env } {
    if (!current) throw new Error('useRealCallbackJwtEnv read outside a test');
    return current;
  }

  return {
    get sqlite() {
      return active().sqlite;
    },
    get env() {
      return active().env;
    },
  };
}
