/** A hidden pending reply must reappear in a mounted inbox at its server deadline. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../../src/hooks/useQueryScope', () => ({ useQueryScope: () => 'deadline-viewer' }));
import { useInboxCount, useInboxList } from '../../../src/components/inbox/useInbox';

function MountedInbox() {
  const count = useInboxCount('project');
  const list = useInboxList('project', 'needs_you');
  return (
    <div>
      {count.data?.needsYou ?? 'loading'} needs you; {list.items.length} visible
    </div>
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('refreshes list and badge once when the pending bound passes, without focus or another notice', async () => {
  vi.useFakeTimers();
  const deadline = Date.now() + 1_000;
  let countCalls = 0;
  let listCalls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      const overdue = Date.now() >= deadline;
      if (path.includes('/inbox/count')) {
        countCalls++;
        return Response.json(
          overdue
            ? { needsYou: 1, blocking: 1 }
            : { needsYou: 0, blocking: 0, nextReplyCheckAt: deadline }
        );
      }
      listCalls++;
      return Response.json({
        items: overdue
          ? [
              {
                ref: 'ask:reply',
                stackKey: 'reply',
                store: 'ask',
                kind: 'question',
                status: 'open',
                projectId: 'project',
                title: 'Undelivered reply',
                blocking: true,
                canAct: true,
                createdAt: new Date().toISOString(),
                answerSpec: { type: 'text' },
                links: [],
              },
            ]
          : [],
        nextCursor: null,
      });
    })
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MountedInbox />
    </QueryClientProvider>
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(screen.getByText('0 needs you; 0 visible')).toBeInTheDocument();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(screen.getByText('1 needs you; 1 visible')).toBeInTheDocument();
  expect(countCalls).toBe(2);
  expect(listCalls).toBe(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(countCalls).toBe(2);
  expect(listCalls).toBe(2);
  view.unmount();
  client.clear();
});
