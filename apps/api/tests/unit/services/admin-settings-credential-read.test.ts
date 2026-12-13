import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { readIntegrationCredentialRows } from '../../../src/services/admin-settings-credential-read';
import { createSqliteD1 } from '../../helpers/sqlite-d1';

const databases: Database.Database[] = [];
afterEach(() => {
  databases.splice(0).forEach((db) => db.close());
  vi.restoreAllMocks();
});
function fixture(ivs: Array<string | null>) {
  const sqlite = new Database(':memory:');
  databases.push(sqlite);
  sqlite.exec(`CREATE TABLE platform_credentials (
    provider TEXT, credential_kind TEXT, encrypted_token TEXT, iv TEXT,
    updated_at TEXT, updated_by TEXT, created_by TEXT, created_at TEXT,
    credential_type TEXT, is_enabled INTEGER
  )`);
  ivs.forEach((iv, i) =>
    sqlite
      .prepare('INSERT INTO platform_credentials VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(
        'github',
        'oauth-client-secret',
        `ciphertext-canary-${i}`,
        iv,
        `2026-12-13T00:00:0${i}Z`,
        'identity-canary',
        null,
        'now',
        'platform-integration',
        1
      )
  );
  return createSqliteD1(sqlite);
}

describe('integration credential row boundary', () => {
  it('keeps good rows on both sides of a malformed row and redacts its warning', async () => {
    const output = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = fixture(['iv-canary-first', null, 'iv-canary-last']);
    const rows = await readIntegrationCredentialRows(db);
    expect(rows.map((row) => row.iv)).toEqual(['iv-canary-last', 'iv-canary-first']);
    const logs = JSON.stringify(output.mock.calls);
    expect(logs).toContain('admin_settings.credential_row_skipped');
    expect(logs).toContain('iv');
    expect(logs).not.toContain('canary');
  });

  it('returns an empty result when every row is malformed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(readIntegrationCredentialRows(fixture([null, null]))).resolves.toEqual([]);
  });
});
