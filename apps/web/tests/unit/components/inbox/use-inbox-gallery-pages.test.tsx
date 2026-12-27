import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { INBOX_RESPONSE_AUTO_PAGES } from '../../../../src/components/inbox/useInboxConversation';
import { useInboxGalleryPages } from '../../../../src/components/inbox/useInboxGalleryPages';

/** A conversation whose every page has another behind it, unless told otherwise. */
function read(over: Partial<Parameters<typeof useInboxGalleryPages>[0]> = {}) {
  const loadMore = vi.fn();
  const thread = { hasMore: true, loadingMore: false, loadError: null, settled: true, loadMore };
  const hook = renderHook((props) => useInboxGalleryPages(props), {
    initialProps: { entries: [] as unknown, ...thread, ...over },
  });
  const arrive = (next: typeof over = {}) =>
    hook.rerender({ entries: [], ...thread, ...over, ...next });
  return { loadMore, arrive, setOpen: (open: boolean) => act(() => hook.result.current(open)) };
}

describe('useInboxGalleryPages', () => {
  it('reads nothing until a file is open, then page after page up to the bound', () => {
    const { loadMore, arrive, setOpen } = read();
    arrive();
    expect(loadMore).not.toHaveBeenCalled();
    setOpen(true);
    expect(loadMore).toHaveBeenCalledTimes(1);
    for (let page = 0; page < INBOX_RESPONSE_AUTO_PAGES + 5; page += 1) arrive();
    expect(loadMore).toHaveBeenCalledTimes(INBOX_RESPONSE_AUTO_PAGES);
  });

  it('stops when the file is closed', () => {
    const { loadMore, arrive, setOpen } = read();
    setOpen(true);
    setOpen(false);
    arrive();
    expect(loadMore).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a page could not be read', { loadError: new Error('down') }],
    ['a page is on its way', { loadingMore: true }],
    ['the conversation is reading its own pages', { settled: false }],
    ['there is nothing further', { hasMore: false }],
  ])('asks for nothing while %s', (_when, over) => {
    const { loadMore, arrive, setOpen } = read(over);
    setOpen(true);
    expect(loadMore).not.toHaveBeenCalled();
    arrive({ hasMore: true, loadingMore: false, loadError: null, settled: true });
    expect(loadMore).toHaveBeenCalledTimes(1);
  });
});
