import type { PersistedClient, Persister } from '@tanstack/query-persist-client-core';
import { createStore, promisifyRequest, type UseStore } from 'idb-keyval';

import {
  buildQueryPersistStorageKey,
  type DehydratedQuery,
  persistedQueryForDisk,
  QUERY_PERSIST_AGE_REFRESH_MS,
  QUERY_PERSIST_KEY_PREFIX,
  QUERY_PERSIST_RESTORE_TIMEOUT_MS,
  QUERY_PERSIST_SCHEMA_VERSION,
  QUERY_PERSIST_THROTTLE_MS,
  restorableQueries,
} from './query-persist-config';

/**
 * The IndexedDB half of query-cache persistence.
 *
 * Split from `query-persist-config.ts` so that `idb-keyval` and this module's
 * machinery stay OUT of the eager bundle: only `useQueryCachePersistence` loads
 * this, and only once a signed-in namespace exists. See that hook's doc comment.
 *
 * Re-exports the pure policy surface so existing importers (and tests) can keep
 * treating `query-persistence` as the single entry point.
 *
 * ## Records
 *
 * A user's cache is one small header record (`storageKey`: when it was last saved)
 * plus one record per query (`storageKey|queryHash`). A write therefore costs what
 * changed, not the whole cache: while a reply streams, only that chat is written.
 * Each write is a single transaction, so a tab closed halfway leaves the previous
 * state, and a query record is complete on its own, so records written by two tabs
 * can be mixed freely.
 *
 * Keys are strings starting with {@link QUERY_PERSIST_KEY_PREFIX} on purpose: tabs
 * still running an older build clear every key with that prefix on sign-out.
 */
export {
  buildQueryPersistStorageKey,
  isSavedProjectCopy,
  PERSISTED_QUERY_OPERATIONS,
  QUERY_PERSIST_MAX_AGE_MS,
  QUERY_PERSIST_RESTORE_TIMEOUT_MS,
  QUERY_PERSIST_SCHEMA_VERSION,
  QUERY_PERSIST_THROTTLE_MS,
  RESTORED_QUERY_GC_TIME_MS,
  shouldDehydratePersistedQuery,
} from './query-persist-config';

/**
 * A `Persister` backed by IndexedDB.
 *
 * Every method is fail-open: IndexedDB is unavailable in some private-browsing
 * modes and can reject on quota. A storage failure must degrade to "no persisted
 * cache", never to a broken app, so failures resolve rather than throw and a
 * failed write disables further writes for the lifetime of the persister.
 */
export interface CancellablePersister extends Persister {
  /**
   * Drop any throttled write that has not landed yet.
   *
   * Needed because `AuthProvider` calls `queryClient.clear()` during an identity
   * transition while the *previous* identity's subscription is still attached
   * (React runs effect cleanup on the following commit). Without this, the
   * resulting empty snapshot could land on the previous user's record after we
   * have already detached, blanking a cache they would otherwise get back on
   * their next sign-in.
   */
  cancelPendingWrites(): void;
}

/** idb-keyval's default database and store, needed directly for one-transaction writes. */
const defaultStore = createStore('keyval-store', 'keyval');

/** Never part of a namespace: `buildLibraryCacheNamespace` URI-encodes the user id. */
const RECORD_SEPARATOR = '|';

function isKeyOf(storageKey: string, key: string): boolean {
  return key === storageKey || key.startsWith(`${storageKey}${RECORD_SEPARATOR}`);
}

/** Delete our records whose key matches, in one transaction. */
function deleteRecords(store: UseStore, matches: (key: string) => boolean): Promise<void> {
  return store('readwrite', (records) => {
    const prefix = `${QUERY_PERSIST_KEY_PREFIX}:`;
    const found = records.getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
    found.onsuccess = () => {
      for (const key of found.result) {
        if (typeof key === 'string' && matches(key)) records.delete(key);
      }
    };
    return promisifyRequest(records.transaction);
  });
}

/** The parts of a query's state that decide whether its record is still current. */
type WrittenState = Partial<
  Pick<DehydratedQuery['state'], 'data' | 'dataUpdatedAt' | 'isInvalidated'>
>;

function isCurrent(written: WrittenState | undefined, state: DehydratedQuery['state']): boolean {
  // Query data is replaced, never edited in place, so the same reference is the
  // same content. The time is compared as well: a refetch that returned identical
  // data keeps the reference but makes it fresh again.
  return (
    written !== undefined &&
    written.data === state.data &&
    written.dataUpdatedAt === state.dataUpdatedAt &&
    written.isInvalidated === state.isInvalidated
  );
}

export function createIdbQueryPersister(
  storageKey: string,
  options: {
    throttleMs?: number;
    store?: UseStore;
    /** Records to leave as they are: not restored, and so never rewritten or deleted. */
    ignores?: (query: DehydratedQuery) => boolean;
  } = {}
): CancellablePersister {
  const throttleMs = options.throttleMs ?? QUERY_PERSIST_THROTTLE_MS;
  const store = options.store ?? defaultStore;
  const recordKey = (queryHash: string) => `${storageKey}${RECORD_SEPARATOR}${queryHash}`;

  let disabled = false;
  let pendingClient: PersistedClient | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastWriteAt = 0;
  /** This tab has read or written the header, so a missing one means it was cleared. */
  let headerSeen = false;
  /** Query records this tab has read or written, by key. */
  const written = new Map<string, WrittenState>();

  const disable = (): void => {
    disabled = true;
    written.clear();
  };

  const cancelPendingWrites = (): void => {
    pendingClient = null;
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const flush = async (): Promise<void> => {
    flushTimer = null;
    const client = pendingClient;
    pendingClient = null;
    if (!client || disabled) return;

    const live = new Set<string>();
    const changed: Array<[string, DehydratedQuery]> = [];
    for (const query of client.clientState.queries) {
      const key = recordKey(query.queryHash);
      live.add(key);
      if (!isCurrent(written.get(key), query.state)) changed.push([key, query]);
    }
    const removed = [...written.keys()].filter((key) => !live.has(key));

    // `persistQueryClientSubscribe` calls us for every event of the WHOLE query
    // cache, so most calls have nothing to write. Only the saved-at time still has
    // to move forward now and then.
    if (
      changed.length === 0 &&
      removed.length === 0 &&
      Date.now() - lastWriteAt < QUERY_PERSIST_AGE_REFRESH_MS
    ) {
      return;
    }

    lastWriteAt = Date.now();
    // Recorded before the write lands: a failed write disables this persister, so
    // the map is never used after it stops matching the disk.
    for (const [key, { state }] of changed) written.set(key, state);
    for (const key of removed) written.delete(key);
    const expectHeader = headerSeen;
    headerSeen = true;

    try {
      await store('readwrite', (records) => {
        const header = records.getKey(storageKey);
        header.onsuccess = () => {
          if (expectHeader && header.result === undefined) {
            // Sign-out or an account change cleared this user's records, here or in
            // another tab. Writing now would put their data back on disk.
            disable();
            return;
          }
          try {
            for (const [key, query] of changed) records.put(persistedQueryForDisk(query), key);
            for (const key of removed) records.delete(key);
            records.put(
              { ...client, clientState: { ...client.clientState, queries: [] } },
              storageKey
            );
          } catch {
            // Data that cannot be stored: keep the previous state as a whole.
            records.transaction.abort();
          }
        };
        return promisifyRequest(records.transaction);
      });
    } catch {
      // Quota exceeded, private mode, or a closed connection. Stop writing —
      // retrying on every cache event would only burn cycles.
      disable();
    }
  };

  return {
    /**
     * Throttled write. TanStack v5 removed `throttleTime` from
     * `persistQueryClient`, and the subscriber fires on every cache event, so
     * without this a busy screen would issue an IDB write per keystroke-ish
     * update. Always coalesces to the most recent snapshot.
     */
    persistClient(client: PersistedClient): void {
      if (disabled) return;
      pendingClient = client;
      if (flushTimer !== null) return;
      const elapsed = Date.now() - lastWriteAt;
      const delay = elapsed >= throttleMs ? 0 : throttleMs - elapsed;
      flushTimer = setTimeout(() => void flush(), delay);
    },

    async restoreClient(): Promise<PersistedClient | undefined> {
      if (disabled) return undefined;
      try {
        const [header, keys, records] = await store('readonly', (stored) => {
          const range = IDBKeyRange.bound(recordKey(''), recordKey('\uffff'));
          return Promise.all([
            promisifyRequest<PersistedClient | undefined>(stored.get(storageKey)),
            promisifyRequest(stored.getAllKeys(range)),
            promisifyRequest<Array<DehydratedQuery | undefined>>(stored.getAll(range)),
          ]);
        });
        // Records of any other schema version are unreadable to this build. Not
        // awaited: rendering waits for the restore.
        void deleteRecords(
          store,
          (key) => !key.startsWith(`${QUERY_PERSIST_KEY_PREFIX}:${QUERY_PERSIST_SCHEMA_VERSION}:`)
        ).catch(() => undefined);

        // Everything else found is tracked, restored or not, so the next write deletes
        // the records that did not make it into the cache.
        const found: DehydratedQuery[] = [];
        records.forEach((query, index) => {
          const key = String(keys[index]);
          if (Array.isArray(query?.queryKey) && options.ignores?.(query)) return;
          written.set(key, query?.state ?? {});
          if (query?.state && Array.isArray(query.queryKey) && recordKey(query.queryHash) === key) {
            found.push(query);
          }
        });
        if (!header) return undefined;
        headerSeen = true;
        return {
          ...header,
          clientState: {
            mutations: [],
            queries: restorableQueries(found, header.timestamp),
          },
        };
      } catch {
        disable();
        return undefined;
      }
    },

    async removeClient(): Promise<void> {
      cancelPendingWrites();
      written.clear();
      headerSeen = false;
      // Not awaited: a restore waits for this, and before the identity is confirmed the deletion
      // itself waits (`storeWritingAfter`). A failure is not recoverable: the records either never
      // existed or IDB is gone.
      void deleteRecords(store, (key) => isKeyOf(storageKey, key)).catch(() => undefined);
    },

    cancelPendingWrites,
  };
}

/**
 * The app's store, except that writes wait for `allowed`.
 *
 * For a cache read before the server has confirmed whose it is: even the clean-up a restore does
 * on its own (outdated records, an expired cache) must not touch the disk until then.
 */
export function storeWritingAfter(allowed: Promise<void>): UseStore {
  return async (mode, callback) => {
    if (mode === 'readwrite') await allowed;
    return defaultStore(mode, callback);
  };
}

/**
 * Delete a namespace's persisted records, of every schema version, without
 * constructing a persister.
 *
 * Used by identity transitions, where the goal is only to make the previous user's
 * records unreadable. A tab still open for that user stops writing once it finds
 * its header gone. Says whether they are gone.
 */
export async function removePersistedQueryCache(
  namespace: string | null | undefined
): Promise<boolean> {
  if (!buildQueryPersistStorageKey(namespace)) return true;
  try {
    await deleteRecords(defaultStore, (key) => {
      const version = key.split(':')[1];
      return isKeyOf(`${QUERY_PERSIST_KEY_PREFIX}:${version}:${namespace}`, key);
    });
    return true;
  } catch {
    // Best effort: the records are already unreachable to the next user because the
    // storage key is namespaced and the allowlist re-checks the active scope.
    return false;
  }
}

/**
 * Delete every persisted query-cache record, for every identity and every schema
 * version.
 *
 * Sign-out has no user context to namespace by (mirroring the no-argument
 * `clearLibraryCache()` it runs beside), and it is the one moment where sweeping
 * records from *all* generations — including ones written by an older
 * {@link QUERY_PERSIST_SCHEMA_VERSION} — is unambiguously correct.
 *
 * Bounded by `timeoutMs`: sign-out must not be able to hang behind IndexedDB.
 * Leaving a record behind is not a leak (the key is namespaced, and the allowlist
 * re-checks the active scope on write), so failing open here is safe.
 */
export async function removeAllPersistedQueryCaches(
  timeoutMs: number = QUERY_PERSIST_RESTORE_TIMEOUT_MS,
  store: UseStore = defaultStore
): Promise<void> {
  try {
    await Promise.race([
      deleteRecords(store, () => true),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  } catch {
    // IndexedDB unavailable or rejected — see the doc comment; failing open is safe.
  }
}
