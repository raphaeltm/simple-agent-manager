/**
 * What reaches IndexedDB, and what is left there, when the cache persists the way
 * the app wires it: a real QueryClient, TanStack's own subscription (which stamps
 * every snapshot with the current time), and the real throttle clock.
 */
import { persistQueryClient } from '@tanstack/query-persist-client-core';
import { dehydrate, QueryClient } from '@tanstack/react-query';
import { clear, createStore, entries, get, keys, set } from 'idb-keyval';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chatQueryKeys, projectQueryKeys } from '../../../src/lib/query-options';
import {
  CHAT_TRANSCRIPT_CACHE_MAX_SESSIONS,
  QUERY_PERSIST_MAX_AGE_MS,
} from '../../../src/lib/query-persist-config';
import {
  buildQueryPersistStorageKey,
  createIdbQueryPersister,
  QUERY_PERSIST_SCHEMA_VERSION,
  removeAllPersistedQueryCaches,
  removePersistedQueryCache,
  shouldDehydratePersistedQuery,
} from '../../../src/lib/query-persistence';
import { readPersistedCache } from '../../helpers/persisted-query-cache';

const USER = 'user-a';
const NAMESPACE = `user:${USER}`;
const STORAGE_KEY = buildQueryPersistStorageKey(NAMESPACE)!;
const HOUR = 3_600_000;

const chatKey = (id: string, user = USER) => chatQueryKeys.sessionMessages(user, 'project-1', id);
const chat = (id: string, text: string) => ({
  session: { id },
  messages: [{ id: `${id}-m1`, content: text }],
  hasMore: false,
  state: null,
});

/** One open tab signed in as `user`. */
async function openTab(user = USER) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const persister = createIdbQueryPersister(buildQueryPersistStorageKey(`user:${user}`)!, {
    throttleMs: 5,
  });
  const [unsubscribe, restored] = persistQueryClient({
    queryClient: client,
    persister,
    maxAge: QUERY_PERSIST_MAX_AGE_MS,
    buster: QUERY_PERSIST_SCHEMA_VERSION,
    hydrateOptions: { defaultOptions: { queries: { gcTime: Infinity } } },
    dehydrateOptions: {
      shouldDehydrateQuery: (query) => shouldDehydratePersistedQuery(query, user),
      shouldDehydrateMutation: () => false,
    },
  });
  await restored;
  const close = () => {
    unsubscribe();
    persister.cancelPendingWrites();
  };
  openTabs.push(close);
  return { client, close };
}
const openTabs: Array<() => void> = [];

/** Long enough for a throttled write to be issued and committed. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

const chatTextOnDisk = async (id: string, user = USER) => {
  const cache = await readPersistedCache(buildQueryPersistStorageKey(`user:${user}`)!);
  const found = cache?.clientState.queries.find((query) => query.queryKey[5] === id);
  return (found?.state.data as ReturnType<typeof chat> | undefined)?.messages[0]?.content;
};

const keysOfUser = async (user = USER) =>
  (await keys())
    .map(String)
    .filter((key) => key.split(':').slice(2).join(':').startsWith(`user:${user}`));

/** Every value handed to IndexedDB from now on, as JSON. */
function recordPuts(): string[] {
  const written: string[] = [];
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey
  ) {
    written.push(JSON.stringify(value));
    return put.call(this, value, key);
  });
  return written;
}

beforeEach(async () => {
  await clear();
});

afterEach(() => {
  for (const close of openTabs.splice(0)) close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('what a write costs', () => {
  it('writes nothing for cache events that change nothing persisted', async () => {
    const { client } = await openTab();
    client.setQueryData(chatKey('one'), chat('one', 'hello'));
    await settle();
    expect(await chatTextOnDisk('one')).toBe('hello');

    const written = recordPuts();
    for (let poll = 0; poll < 4; poll += 1) {
      // A screen polling something that is never persisted.
      client.setQueryData(['nodes', 'list'], [{ poll }]);
      await settle();
    }
    expect(written).toEqual([]);

    // The spy and the subscription are live: a real change is written.
    client.setQueryData(chatKey('one'), chat('one', 'changed'));
    await settle();
    expect(written.join()).toContain('changed');
  });

  it('writes only the chat that is streaming, not every cached chat', async () => {
    const { client } = await openTab();
    for (const id of ['quiet-1', 'quiet-2', 'streaming']) {
      client.setQueryData(chatKey(id), chat(id, `text of ${id}`));
    }
    await settle();

    const written = recordPuts();
    for (const text of ['a', 'ab', 'abc']) {
      client.setQueryData(chatKey('streaming'), chat('streaming', text));
      await settle();
    }

    expect(written.join()).toContain('"content":"abc"');
    expect(written.join()).not.toContain('text of quiet');
    // The quiet chats are still there for the next load.
    expect(await chatTextOnDisk('quiet-1')).toBe('text of quiet-1');
    expect(await chatTextOnDisk('quiet-2')).toBe('text of quiet-2');
    expect(await chatTextOnDisk('streaming')).toBe('abc');
  });

  it('writes a change made in the same millisecond as the one before it', async () => {
    const { client } = await openTab();
    const updatedAt = Date.now();
    client.setQueryData(chatKey('one'), chat('one', 'first'), { updatedAt });
    await settle();
    expect(await chatTextOnDisk('one')).toBe('first');
    client.setQueryData(chatKey('one'), chat('one', 'second'), { updatedAt });
    await settle();
    expect(await chatTextOnDisk('one')).toBe('second');
  });

  it('does not rewrite restored chats after a reload', async () => {
    const first = await openTab();
    first.client.setQueryData(chatKey('one'), chat('one', 'text of one'));
    await settle();
    first.close();

    const written = recordPuts();
    const second = await openTab();
    second.client.setQueryData(chatKey('two'), chat('two', 'text of two'));
    await settle();

    expect(second.client.getQueryData(chatKey('one'))).toEqual(chat('one', 'text of one'));
    expect(written.join()).toContain('text of two');
    expect(written.join()).not.toContain('text of one');
  });
});

describe('age', () => {
  const dataUpdatedAtOnDisk = async (id: string) =>
    (await readPersistedCache(STORAGE_KEY))?.clientState.queries.find(
      (query) => query.queryKey[5] === id
    )?.state.dataUpdatedAt;

  it('counts data that was refetched unchanged as fresh', async () => {
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ['Date'] });
    const { client } = await openTab();
    client.setQueryData(chatKey('one'), chat('one', 'same'));
    await settle();
    const before = client.getQueryData(chatKey('one'));
    expect(await dataUpdatedAtOnDisk('one')).toBe(start);

    vi.setSystemTime(start + 20 * HOUR);
    await client.fetchQuery({
      queryKey: chatKey('one'),
      queryFn: () => Promise.resolve(chat('one', 'same')),
    });
    await settle();

    // The refetch kept the very same object, so only the time can tell.
    expect(client.getQueryData(chatKey('one'))).toBe(before);
    expect(await dataUpdatedAtOnDisk('one')).toBe(start + 20 * HOUR);
  });

  it('keeps an invalidated chat marked as needing a refetch', async () => {
    const { client } = await openTab();
    client.setQueryData(chatKey('one'), chat('one', 'text'));
    await settle();
    await client.invalidateQueries({ queryKey: chatKey('one') });
    await settle();
    const onDisk = await readPersistedCache(STORAGE_KEY);
    expect(onDisk?.clientState.queries.map((query) => query.state.isInvalidated)).toEqual([true]);
  });

  it('does not let one tab keep the expired data of a closed tab alive', async () => {
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ['Date'] });
    const staysOpen = await openTab();
    const closed = await openTab();
    closed.client.setQueryData(chatKey('old'), chat('old', 'old text'));
    await settle();
    closed.close();

    // Another tab goes on saving for more than the 24 hours data may be kept.
    vi.setSystemTime(start + 25 * HOUR);
    staysOpen.client.setQueryData(chatKey('new'), chat('new', 'new text'));
    await settle();

    const next = await openTab();
    expect(next.client.getQueryData(chatKey('new'))).toEqual(chat('new', 'new text'));
    expect(next.client.getQueryData(chatKey('old'))).toBeUndefined();
  });

  it('keeps moving the saved-at time forward while nothing changes', async () => {
    const start = Date.now();
    vi.useFakeTimers({ now: start, toFake: ['Date'] });
    const { client, close } = await openTab();
    client.setQueryData(chatKey('one'), chat('one', 'read all day'));
    await settle();

    // Open on unchanged data for 20 hours, then closed for 20 more.
    vi.setSystemTime(start + 20 * HOUR);
    client.setQueryData(['nodes', 'list'], []);
    await settle();
    expect((await get<{ timestamp: number }>(STORAGE_KEY))?.timestamp).toBe(start + 20 * HOUR);
    close();

    vi.setSystemTime(start + 40 * HOUR);
    const next = await openTab();
    expect(next.client.getQueryData(chatKey('one'))).toEqual(chat('one', 'read all day'));
    next.close();

    // 24 hours after the last save it is gone, from memory and from disk.
    vi.setSystemTime(start + 45 * HOUR);
    const late = await openTab();
    expect(late.client.getQueryData(chatKey('one'))).toBeUndefined();
    expect(await keysOfUser()).toEqual([]);

    // Discarding the expired cache is not a sign-out: this tab goes on saving.
    late.client.setQueryData(chatKey('two'), chat('two', 'the next day'));
    await settle();
    expect(await chatTextOnDisk('two')).toBe('the next day');
  });
});

describe('storage stays bounded', () => {
  it('deletes the record of a query that left the cache', async () => {
    const { client } = await openTab();
    client.setQueryData(chatKey('kept'), chat('kept', 'kept text'));
    client.setQueryData(chatKey('evicted'), chat('evicted', 'evicted text'));
    await settle();
    expect(JSON.stringify(await entries())).toContain('evicted text');

    client.removeQueries({ queryKey: chatKey('evicted') });
    await settle();

    expect(JSON.stringify(await entries())).not.toContain('evicted text');
    expect(await chatTextOnDisk('kept')).toBe('kept text');
  });

  it('keeps the cap on chats when several tabs each cached their own', async () => {
    const cap = CHAT_TRANSCRIPT_CACHE_MAX_SESSIONS;
    const now = Date.now();
    const tabs = [await openTab(), await openTab()];
    for (const [tab, { client }] of tabs.entries()) {
      for (let n = 0; n < cap; n += 1) {
        const id = `tab${tab}-${n}`;
        const age = (1 - tab) * cap + n;
        client.setQueryData(chatKey(id), chat(id, id), { updatedAt: now - age * 1000 });
      }
    }
    await settle();
    expect(await keysOfUser()).toHaveLength(2 * cap + 1);
    for (const { close } of tabs) close();

    const next = await openTab();
    const restored = next.client
      .getQueryCache()
      .findAll({ queryKey: chatQueryKeys.transcripts(USER) });
    // The newest ones, not the first by key: everything of the second tab.
    expect(restored.map((query) => String(query.queryKey[5])).sort()).toEqual(
      Array.from({ length: cap }, (_, n) => `tab1-${n}`).sort()
    );
    // The next write drops the rest from disk.
    next.client.setQueryData(projectQueryKeys.list(USER, 50), []);
    await settle();
    expect(await keysOfUser()).toHaveLength(cap + 2);
  });

  it('skips and removes a malformed record without losing the others', async () => {
    const first = await openTab();
    first.client.setQueryData(chatKey('good'), chat('good', 'good text'));
    await settle();
    first.close();
    await set(`${STORAGE_KEY}|broken`, { state: null });
    await set(`${STORAGE_KEY}|empty`, undefined);
    await set(`${STORAGE_KEY}|broken-key`, {
      queryHash: 'broken-key',
      state: { dataUpdatedAt: Date.now() },
    });

    const next = await openTab();
    expect(next.client.getQueryData(chatKey('good'))).toEqual(chat('good', 'good text'));
    next.client.setQueryData(chatKey('more'), chat('more', 'more'));
    await settle();
    expect((await keysOfUser()).filter((key) => /broken|empty/.test(key))).toEqual([]);
    expect(await chatTextOnDisk('good')).toBe('good text');
  });
});

describe('clearing', () => {
  /** What a build before per-query records left on disk. */
  async function writeOldFormat(user: string) {
    const client = new QueryClient();
    client.setQueryData(chatKey('old', user), chat('old', `old build text of ${user}`));
    await set(`sam-query-cache:v1:user:${user}`, {
      timestamp: Date.now(),
      buster: 'v1',
      clientState: dehydrate(client),
    });
  }

  async function signedInTab(user: string) {
    const tab = await openTab(user);
    tab.client.setQueryData(chatKey('one', user), chat('one', `private text of ${user}`));
    await settle();
    return tab;
  }

  it("removes every record of one user, in both formats, and nobody else's", async () => {
    // `user-ab` starts with `user-a`: a prefix match must not reach it.
    const users = [USER, 'user-ab'];
    for (const user of users) {
      (await signedInTab(user)).close();
    }
    // Written last: loading the new build deletes old-format records.
    for (const user of users) await writeOldFormat(user);
    const before = JSON.stringify(await entries());
    expect(before).toContain('private text of user-a"');
    expect(before).toContain('old build text of user-a"');

    await removePersistedQueryCache(NAMESPACE);

    const after = JSON.stringify(await entries());
    expect(after).not.toContain('text of user-a"');
    expect(after).toContain('private text of user-ab"');
    expect(after).toContain('old build text of user-ab"');
  });

  it('removes every record of every user on sign-out, and nothing else', async () => {
    const users = [USER, 'user-b'];
    for (const user of users) {
      (await signedInTab(user)).close();
    }
    // Written last: loading the new build deletes old-format records.
    for (const user of users) await writeOldFormat(user);
    await set('sam-library:user:other', { unrelated: true });
    expect((await keys()).filter((key) => String(key).startsWith('sam-query-cache:'))).toHaveLength(
      6
    );

    await removeAllPersistedQueryCaches();

    expect(await keys()).toEqual(['sam-library:user:other']);
  });

  it('never restores one user into the session of another', async () => {
    (await signedInTab(USER)).close();
    const other = await openTab('user-b');
    expect(other.client.getQueryCache().getAll()).toEqual([]);
    other.close();
    // Control: its owner gets it back.
    const owner = await openTab(USER);
    expect(owner.client.getQueryData(chatKey('one'))).toEqual(
      chat('one', 'private text of user-a')
    );
  });

  it.each([
    ['sign-out', () => removeAllPersistedQueryCaches()],
    ['an account change', () => removePersistedQueryCache(NAMESPACE)],
  ])('writes nothing back after %s, in this tab or another one', async (_label, clearCache) => {
    const here = await signedInTab(USER);
    const elsewhere = await openTab(USER);
    elsewhere.client.setQueryData(chatKey('two'), chat('two', 'seen in another tab'));
    await settle();
    expect(JSON.stringify(await entries())).toContain('seen in another tab');

    await clearCache();
    expect(await keysOfUser()).toEqual([]);

    // The reply is still streaming while the sign-out request is on its way.
    const written = recordPuts();
    here.client.setQueryData(chatKey('one'), chat('one', 'late chunk'));
    elsewhere.client.setQueryData(chatKey('two'), chat('two', 'late chunk'));
    await settle();
    here.client.setQueryData(chatKey('one'), chat('one', 'later chunk'));
    await settle();
    expect(await keysOfUser()).toEqual([]);
    expect(written).toEqual([]);

    // Signing in again starts a cache that works.
    const again = await openTab(USER);
    again.client.setQueryData(chatKey('new'), chat('new', 'new session'));
    await settle();
    expect(await chatTextOnDisk('new')).toBe('new session');
  });

  it('writes nothing back from a reloaded tab that had not saved yet', async () => {
    (await signedInTab(USER)).close();
    const reloaded = await openTab(USER);
    expect(reloaded.client.getQueryData(chatKey('one'))).toBeDefined();

    await removeAllPersistedQueryCaches();
    reloaded.client.setQueryData(chatKey('one'), chat('one', 'late chunk'));
    await settle();

    expect(await keysOfUser()).toEqual([]);
  });

  it('discards the cache of an older build, also when its tab is still writing', async () => {
    // The old build's own connection stays open for the whole upgrade. The new
    // build opens the same database version, so neither can block the other.
    const oldTab = createStore('keyval-store', 'keyval');
    await writeOldFormat(USER);
    expect(await get(`sam-query-cache:v1:${NAMESPACE}`, oldTab)).toBeDefined();

    const upgraded = await openTab();
    expect(upgraded.client.getQueryCache().getAll()).toEqual([]);
    upgraded.client.setQueryData(chatKey('one'), chat('one', 'new build'));
    await settle();
    expect(await keysOfUser()).not.toContain(`sam-query-cache:v1:${NAMESPACE}`);
    expect(await chatTextOnDisk('one')).toBe('new build');

    // The old tab writes again; it neither damages the new records nor survives
    // the next load.
    await set(`sam-query-cache:v1:${NAMESPACE}`, { timestamp: Date.now() }, oldTab);
    expect(await chatTextOnDisk('one')).toBe('new build');
    await openTab();
    await settle();
    expect(await keysOfUser()).not.toContain(`sam-query-cache:v1:${NAMESPACE}`);

    // The old build signs out by deleting every string key with this prefix.
    const oldSweep = (await keys(oldTab)).filter(
      (key) => typeof key === 'string' && key.startsWith('sam-query-cache:')
    );
    expect(oldSweep).toEqual(await keys());
  });
});

describe('interrupted writes', () => {
  async function tabWithTwoChats() {
    const tab = await openTab();
    tab.client.setQueryData(chatKey('one'), chat('one', 'saved one'));
    tab.client.setQueryData(chatKey('two'), chat('two', 'saved two'));
    await settle();
    return tab;
  }

  it.each([
    [
      'the tab closes halfway (the browser aborts the transaction)',
      (records: IDBObjectStore) => records.transaction.abort(),
    ],
    [
      'the disk quota is reached',
      () => {
        throw new DOMException('full', 'QuotaExceededError');
      },
    ],
  ])('keeps the previous state as a whole when %s', async (_label, interrupt) => {
    const { client } = await tabWithTwoChats();
    const put = IDBObjectStore.prototype.put;
    let puts = 0;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey
    ) {
      puts += 1;
      if (puts === 2) interrupt(this);
      return put.call(this, value, key);
    });

    client.setQueryData(chatKey('one'), chat('one', 'half written'));
    client.setQueryData(chatKey('two'), chat('two', 'half written'));
    await settle();
    expect(puts).toBe(2);
    vi.restoreAllMocks();

    expect(await chatTextOnDisk('one')).toBe('saved one');
    expect(await chatTextOnDisk('two')).toBe('saved two');

    // Failing storage is not retried on every event.
    const written = recordPuts();
    client.setQueryData(chatKey('one'), chat('one', 'after the failure'));
    await settle();
    expect(written).toEqual([]);
  });
});
