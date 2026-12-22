import * as v from 'valibot';

import { log } from '../lib/logger';
import { settingsUnavailable } from './admin-settings-unavailable';
import { DEFAULT_CONFIG_READ_TIMEOUT_MS } from './config-read-deadline';
import { withDeadline } from './fetch-timeout';
import { INTEGRATION_CREDENTIAL_TYPE } from './platform-config-store';

/** Shared row shape; runtime resolution and admin snapshots retain distinct failure policies. */
export const credentialRowSchema = v.object({
  provider: v.string(),
  kind: v.string(),
  ciphertext: v.string(),
  iv: v.string(),
  updatedAt: v.string(),
  updatedBy: v.nullable(v.string()),
});
export type CredentialRow = v.InferOutput<typeof credentialRowSchema>;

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
        .all<unknown>();
      if (!result.success)
        throw settingsUnavailable(undefined, 'credential_read', startedAt, 'invalid_result');
      const rows: CredentialRow[] = [];
      for (const row of result.results) {
        const parsed = v.safeParse(credentialRowSchema, row);
        if (parsed.success) {
          rows.push(parsed.output);
          continue;
        }
        // Only schema-owned field names may leave this secret-adjacent boundary.
        const field = parsed.issues[0]?.path?.[0]?.key;
        log.warn('admin_settings.credential_row_skipped', {
          context: 'platform_credentials',
          reason: 'invalid_shape',
          field:
            typeof field === 'string' && Object.hasOwn(credentialRowSchema.entries, field)
              ? field
              : 'row',
        });
      }
      return rows;
    }, DEFAULT_CONFIG_READ_TIMEOUT_MS);
  } catch (error) {
    throw settingsUnavailable(error, 'credential_read', startedAt);
  }
}
