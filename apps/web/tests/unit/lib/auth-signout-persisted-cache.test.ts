/**
 * Signing out with a live cache subscription and a real IndexedDB. Separate from
 * `auth-signout.test.ts`, which mocks the persistence module file-wide.
 */
import { persistQueryClient } from '@tanstack/query-persist-client-core';
import { QueryClient } from '@tanstack/react-query';
import { clear, entries, keys } from 'idb-keyval';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chatQueryKeys } from '../../../src/lib/query-options';
import {
  buildQueryPersistStorageKey,
  createIdbQueryPersister,
} from '../../../src/lib/query-persistence';

const { mockSignOut } = vi.hoisted(() => ({ mockSignOut: vi.fn() }));
vi.mock('better-auth/react', () => ({
  createAuthClient: () => ({ signOut: mockSignOut, signIn: {}, useSession: vi.fn() }),
}));

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

describe('signOut with a cached chat on disk', () => {
  beforeEach(async () => {
    await clear();
    Object.defineProperty(window, 'location', { value: { href: '' }, writable: true });
  });
  afterEach(() => vi.clearAllMocks());

  it('leaves no record behind, even when a reply streams during the request', async () => {
    const client = new QueryClient();
    const persister = createIdbQueryPersister(buildQueryPersistStorageKey('user:user-a')!, {
      throttleMs: 5,
    });
    const [unsubscribe, restored] = persistQueryClient({ queryClient: client, persister });
    await restored;
    const stream = (text: string) =>
      client.setQueryData(chatQueryKeys.sessionMessages('user-a', 'project-1', 'chat-1'), {
        messages: [{ id: 'm1', content: text }],
      });
    stream('private text');
    await settle();
    expect(JSON.stringify(await entries())).toContain('private text');

    mockSignOut.mockImplementation(async () => {
      stream('private text, continued');
      await settle();
      return { data: { success: true }, error: null };
    });
    const { signOut } = await import('../../../src/lib/auth');
    await signOut();
    await settle();
    unsubscribe();

    expect(mockSignOut).toHaveBeenCalledOnce();
    expect(await keys()).toEqual([]);
  });
});
