/**
 * The workspace page cancels its git status and worktrees reads while Stop waits. That only
 * works if the cancel signal reaches `fetch` itself.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getGitStatus, getWorktrees } from '../../../src/lib/api/files';

const fetchMock = vi.fn();

describe('machine reads pass their cancel signal to fetch', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('getGitStatus', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ staged: [], unstaged: [], untracked: [] }), { status: 200 })
    );
    const controller = new AbortController();
    await getGitStatus('https://ws-1.example.com', 'ws-1', 'tok', undefined, controller.signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/workspaces/ws-1/git/status');
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });

  it('getWorktrees', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ worktrees: [] }), { status: 200 }));
    const controller = new AbortController();
    await getWorktrees('https://ws-1.example.com', 'ws-1', 'tok', controller.signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/workspaces/ws-1/worktrees');
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });
});
