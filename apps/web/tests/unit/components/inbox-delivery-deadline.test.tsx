/** A hidden pending reply must reappear in a mounted inbox at its server deadline. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../../src/hooks/useQueryScope', () => ({ useQueryScope: () => 'deadline-viewer' }));
import {
  INBOX_WITH_AGENT_REFRESH_MS,
  useInboxCount,
  useInboxList,
} from '../../../src/components/inbox/useInbox';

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
            : { needsYou: 0, blocking: 0, nextReplyCheckInMs: deadline - Date.now() }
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

it.each([-3_600_000, 3_600_000])(
  'uses server-relative delay with browser clock offset %i and re-arms a repeated response',
  async (clockOffset) => {
    vi.useFakeTimers();
    const serverStart = Date.UTC(2026, 11, 8);
    vi.setSystemTime(serverStart + clockOffset);
    const serverNow = () => Date.now() - clockOffset;
    const deadline = serverStart + 1_000;
    let countCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (!String(input).includes('/inbox/count'))
          return Response.json({ items: [], nextCursor: null });
        countCalls++;
        // The second successful response repeats the first duration (for example a cached read).
        // It must replace the first timer rather than leaving an already-fired effect stranded.
        return Response.json(
          serverNow() >= deadline
            ? { needsYou: 1, blocking: 0 }
            : { needsYou: 0, blocking: 0, nextReplyCheckInMs: 1_000 }
        );
      })
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <MountedInbox />
      </QueryClientProvider>
    );
    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
    };
    await advance(0);
    expect(countCalls).toBe(1);
    expect(screen.getByText('0 needs you; 0 visible')).toBeInTheDocument();
    await advance(499);
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['auth', 'deadline-viewer', 'inbox', 'count'] });
    });
    await advance(0);
    expect(countCalls).toBe(2);
    await advance(500);
    // The old timer was removed after the duplicate successful response.
    expect(countCalls).toBe(2);
    await advance(500);
    expect(countCalls).toBe(3);
    expect(screen.getByText('1 needs you; 0 visible')).toBeInTheDocument();
    await advance(60_000);
    expect(countCalls).toBe(3);
    view.unmount();
    client.clear();
  }
);

it('bounds a nonpositive relative delay and stops after the server clears it', async () => {
  vi.useFakeTimers();
  let countCalls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/inbox/count'))
        return Response.json({ items: [], nextCursor: null });
      countCalls++;
      return Response.json(
        countCalls === 1
          ? { needsYou: 0, blocking: 0, nextReplyCheckInMs: 0 }
          : { needsYou: 1, blocking: 0 }
      );
    })
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MountedInbox />
    </QueryClientProvider>
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(countCalls).toBe(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(INBOX_WITH_AGENT_REFRESH_MS);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(countCalls).toBe(2);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(countCalls).toBe(2);
  view.unmount();
  client.clear();
});
