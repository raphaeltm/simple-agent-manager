import { settingsUnavailable } from './admin-settings-unavailable';
import { DEFAULT_CONFIG_READ_TIMEOUT_MS } from './config-read-deadline';
import { withDeadline } from './fetch-timeout';
import { INTEGRATION_CREDENTIAL_TYPE } from './platform-config-store';

export type CredentialRow = {
  provider: string;
  kind: string;
  ciphertext: string;
  iv: string;
  updatedAt: string;
  updatedBy: string | null;
};

/** Classify once in the shared promise, before starter and joiner paths diverge. */
export async function readIntegrationCredentialRows(db: D1Database): Promise<CredentialRow[]> {
  const startedAt = Date.now();
  try {
    return await withDeadline(async () => {
      const result = await db
        .prepare(
          'SELECT provider,credential_kind AS kind,encrypted_token AS ciphertext,iv,updated_at AS updatedAt,COALESCE(updated_by,created_by) AS updatedBy FROM platform_credentials WHERE credential_type=? AND is_enabled=1 ORDER BY updated_at DESC,created_at DESC'
        )
        .bind(INTEGRATION_CREDENTIAL_TYPE)
        .all<CredentialRow>();
      if (!result.success)
        throw settingsUnavailable(undefined, 'credential_read', startedAt, 'invalid_result');
      return result.results;
    }, DEFAULT_CONFIG_READ_TIMEOUT_MS);
  } catch (error) {
    throw settingsUnavailable(error, 'credential_read', startedAt);
  }
}
