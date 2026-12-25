/**
 * `usePendingArchive` reports, when a send settles, which batch is still in its Undo window. The
 * inbox walk keeps those items hidden as in flight and lets the rest show again if they change,
 * so the report must be read at that moment, not from the last render.
 */
import type { InboxItem } from '@simple-agent-manager/shared';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ archiveInboxItem: vi.fn() }));
vi.mock('../../../src/lib/api', () => ({ archiveInboxItem: api.archiveInboxItem }));

const { usePendingArchive, INBOX_ARCHIVE_UNDO_MS } =
  await import('../../../src/components/inbox/usePendingArchive');

const item = (ref: string) => ({ ref, projectId: 'p1', title: ref }) as unknown as InboxItem;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('usePendingArchive — what is still pending when a send settles', () => {
  it('reports nothing pending once the batch it sent settles, before any re-render', async () => {
    api.archiveInboxItem.mockResolvedValue(undefined);
    const onSettled = vi.fn();
    const { result } = renderHook(() => usePendingArchive({ onSettled, onFailed: vi.fn() }));
    act(() => result.current.schedule([item('ask:a')]));
    // The Undo window ends: the batch is sent and settles in the same turn.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INBOX_ARCHIVE_UNDO_MS);
    });
    expect(api.archiveInboxItem).toHaveBeenCalledWith('p1', 'ask:a', { keepalive: false });
    expect(onSettled).toHaveBeenCalledOnce();
    expect(onSettled).toHaveBeenCalledWith([]);
  });

  it('reports the next batch, still in its Undo window, when an earlier one settles', async () => {
    let finish!: () => void;
    api.archiveInboxItem.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    const onSettled = vi.fn();
    const { result } = renderHook(() => usePendingArchive({ onSettled, onFailed: vi.fn() }));
    act(() => result.current.schedule([item('ask:a')]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INBOX_ARCHIVE_UNDO_MS);
    });
    // A is in flight; B is archived next and waits out its Undo window.
    act(() => result.current.schedule([item('ask:b')]));
    await act(async () => finish());
    expect(onSettled).toHaveBeenCalledWith([item('ask:b')]);
  });
});
