/**
 * A browser tab and the installed app of one browser profile share their storage. The tab must
 * leave the app's saved project copies exactly as they are (`lib/saved-identity.ts`).
 */
import { dehydrate } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { clear, entries } from 'idb-keyval';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useQueryCachePersistence } from '../../../src/hooks/useQueryCachePersistence';
import { queryClient } from '../../../src/lib/query-client';
import { chatQueryKeys, projectQueryKeys } from '../../../src/lib/query-options';
import {
  buildQueryPersistStorageKey,
  QUERY_PERSIST_SCHEMA_VERSION,
} from '../../../src/lib/query-persistence';
import { seedPersistedCache } from '../../helpers/persisted-query-cache';

const USER = 'user-1';
const NAMESPACE = `user:${USER}`;
const CHAT = chatQueryKeys.sessionMessages(USER, 'project-1', 'chat-1');
const COPY = projectQueryKeys.savedCopy(USER, 'project-1');

const recordOf = async (part: string) =>
  JSON.stringify((await entries()).find(([key]) => String(key).includes(part))?.[1]);

/** Open the app on a device where the installed app saved a chat and its project. */
async function openOnSharedDevice(installed: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({ matches: installed && query === '(display-mode: standalone)' }))
  );
  const { result } = renderHook(() => useQueryCachePersistence(NAMESPACE, USER));
  await waitFor(() => expect(result.current).toBe(false));
  // Both cases restored something, so a missing copy is not a restore that never ran.
  expect(queryClient.getQueryData(CHAT)).toBeDefined();
}

describe('saved project copies in shared storage', () => {
  beforeEach(async () => {
    await clear();
    queryClient.clear();
    queryClient.setQueryData(CHAT, { messages: [{ id: 'm1' }], hasMore: false });
    queryClient.setQueryData(COPY, { id: 'project-1', name: 'Project' });
    await seedPersistedCache(buildQueryPersistStorageKey(NAMESPACE)!, {
      buster: QUERY_PERSIST_SCHEMA_VERSION,
      timestamp: Date.now(),
      clientState: dehydrate(queryClient),
    });
    queryClient.clear();
  });
  afterEach(() => {
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  it('are not loaded, rewritten or deleted by a browser tab', async () => {
    const chatBefore = await recordOf('chat-1');
    const copyBefore = await recordOf('saved-copy');
    expect(copyBefore).toContain('Project');

    await openOnSharedDevice(false);
    expect(queryClient.getQueryData(COPY)).toBeUndefined();

    // What resuming a chat after a usage limit does (`ProviderLimitResume.tsx`): every query is
    // marked out of date, and so written again.
    await queryClient.invalidateQueries();
    await waitFor(async () => expect(await recordOf('chat-1')).not.toBe(chatBefore), {
      timeout: 3_000,
    });
    expect(await recordOf('saved-copy')).toBe(copyBefore);
  });

  it('are loaded by the installed app', async () => {
    await openOnSharedDevice(true);
    expect(queryClient.getQueryData(COPY)).toEqual({ id: 'project-1', name: 'Project' });
  });
});
