import type { PersistedClient } from '@tanstack/query-persist-client-core';
import { get } from 'idb-keyval';
import { vi } from 'vitest';

import { createIdbQueryPersister } from '../../src/lib/query-persistence';

/** Put a cache on disk the way the app does: through the real persister. */
export async function seedPersistedCache(
  storageKey: string,
  client: PersistedClient
): Promise<void> {
  const persister = createIdbQueryPersister(storageKey, { throttleMs: 0 });
  persister.persistClient(client);
  await vi.waitFor(async () => {
    if ((await get(storageKey)) === undefined) throw new Error('not written yet');
  });
}

/** What the next page load would read back. */
export async function readPersistedCache(storageKey: string): Promise<PersistedClient | undefined> {
  return createIdbQueryPersister(storageKey).restoreClient();
}
