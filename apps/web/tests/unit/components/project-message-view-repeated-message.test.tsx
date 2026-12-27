/**
 * A message the person sends must appear between the agent's replies, live, even when it repeats
 * an earlier message word for word.
 *
 * On staging a short reply joined the end of the previous long reply's bubble and the person's
 * message between them was missing until a reload. The live merge dropped every user row whose
 * text matched a user row already loaded, a guard against an old double delivery that the server
 * now removes itself (`persistMessageBatch` content dedup). With the row gone, the two replies
 * were adjacent, and the transcript joins adjacent agent text into one bubble.
 *
 * These tests push the frames the server sends through the real socket hook into the real view.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getChatSession: vi.fn(), sendFollowUpPrompt: vi.fn() }));

vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  getChatSession: mocks.getChatSession,
  sendFollowUpPrompt: mocks.sendFollowUpPrompt,
  listChatMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: false }),
  getReportIssueConfig: vi.fn().mockResolvedValue({ enabled: false }),
  getTranscribeApiUrl: () => 'https://api.test/api/transcribe',
}));
vi.mock('../../../src/lib/api/comments', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api/comments')>()),
  listMessageComments: vi.fn().mockResolvedValue({ comments: [] }),
}));
vi.mock('../../../src/components/AuthProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/components/AuthProvider')>()),
  useAuth: () => ({ user: { id: 'user-1' }, isSuperadmin: false, isLoading: false }),
}));
vi.mock('react-virtuoso', async () =>
  (await import('../../helpers/virtuoso-mock')).createVirtuosoModuleMock()
);

import { ProjectMessageView } from '../../../src/components/project-message-view';
import { FakeWebSocket } from '../helpers/fake-websocket';

const SESSION_ID = 'sess-repeat';
const PROMPT = 'Reply with one short sentence.';
const FIRST_REPLY = 'The first answer, written at length. '.repeat(12).trim();
const LONG_REPLY = 'The long answer explains the scheduler in detail. '.repeat(20).trim();
const SHORT_REPLY = 'Done.';

function row(id: string, role: string, content: string, sequence: number) {
  return {
    id,
    sessionId: SESSION_ID,
    role,
    content,
    toolMetadata: null,
    createdAt: 1_000 + sequence,
    sequence,
  };
}

/** The chat after one earlier exchange with the same prompt, and a long reply to another. */
const LOADED = [
  row('u1', 'user', PROMPT, 1),
  row('a1', 'assistant', FIRST_REPLY, 2),
  row('u2', 'user', 'Now explain the scheduler.', 3),
  row('a2', 'assistant', LONG_REPLY, 4),
];

function sessionDetail(messages: ReturnType<typeof row>[]) {
  return {
    session: {
      id: SESSION_ID,
      workspaceId: null,
      viewerAccess: 'owner',
      topic: 'Repeated message',
      status: 'active',
      messageCount: messages.length,
      startedAt: 1,
      endedAt: null,
      createdAt: 1,
    },
    messages,
    hasMore: false,
    state: { activity: 'idle', activityAt: 1, promptStartedAt: null, statusError: null },
  };
}

/** The person's message as the server stored it. */
const STORED_PROMPT = row('u3', 'user', PROMPT, 5);

async function openChat() {
  mocks.getChatSession.mockResolvedValue(sessionDetail(LOADED));
  const client = new QueryClient();
  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ProjectMessageView projectId="proj-1" sessionId={SESSION_ID} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  await waitFor(() => expect(screen.getAllByText(PROMPT)).toHaveLength(1));
  const socket = await waitFor(() => {
    const found = FakeWebSocket.instances.findLast((ws) => ws.url.includes(SESSION_ID));
    if (!found) throw new Error('the chat has not opened its socket');
    return found;
  });
  await act(async () => socket.open());

  let live = socket;
  const deliver = async (frame: unknown) => {
    await act(async () => {
      live.deliver(frame);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  return {
    container,
    /** Drops the socket and waits for the hook's reconnect, which re-reads the newest window. */
    reconnect: async () => {
      const dropped = live;
      await act(async () => dropped.close(1006));
      live = await waitFor(
        () => {
          const next = FakeWebSocket.instances.findLast((ws) => ws.url.includes(SESSION_ID));
          if (!next || next === dropped) throw new Error('the chat has not reconnected');
          return next;
        },
        { timeout: 5_000 }
      );
      await act(async () => {
        live.open();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
    /** The server's broadcast of the accepted prompt (`acceptPromptDelivery`). */
    userMessage: () =>
      deliver({
        type: 'message.new',
        payload: {
          sessionId: SESSION_ID,
          messageId: 'u3',
          role: 'user',
          content: PROMPT,
          toolMetadata: null,
          createdAt: 1_005,
          sequence: 5,
          origin: null,
        },
      }),
    /** The agent's reply, persisted from a VM agent batch. */
    reply: () =>
      deliver({
        type: 'messages.batch',
        payload: {
          sessionId: SESSION_ID,
          count: 1,
          messages: [{ ...row('a3', 'assistant', SHORT_REPLY, 6), origin: null }],
        },
      }),
    /** Ids of the user rows in the transcript cache the view renders from. */
    userRowIds: () =>
      client
        .getQueriesData<{ messages?: { id: string; role: string }[] }>({})
        .flatMap(([, data]) => data?.messages ?? [])
        .filter((message) => message.role === 'user')
        .map((message) => message.id),
    /** Every message bubble on screen, in order. */
    bubbles: () => [...container.querySelectorAll('.prose')].map((el) => el.textContent ?? ''),
  };
}

const LOADED_BUBBLES = [PROMPT, FIRST_REPLY, 'Now explain the scheduler.', LONG_REPLY];

/** The person's message sits in its own bubble between the long reply and the short one. */
async function expectSeparateReplies(chat: Awaited<ReturnType<typeof openChat>>) {
  // A new reply types out over a few frames; wait for it to finish.
  await waitFor(() => expect(chat.bubbles()).toEqual([...LOADED_BUBBLES, PROMPT, SHORT_REPLY]));
}

/** Types the prompt into the composer and sends it, with the POST held open by the caller. */
async function sendPrompt(chat: Awaited<ReturnType<typeof openChat>>, text: string) {
  const composer = chat.container.querySelector('textarea');
  if (!composer) throw new Error('the chat has no composer');
  fireEvent.change(composer, { target: { value: text } });
  await act(async () => {
    fireEvent.keyDown(composer, { key: 'Enter', ctrlKey: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(mocks.sendFollowUpPrompt).toHaveBeenCalledTimes(1);
}

/** A send whose POST resolves only when the test says so, as the durable route answers it. */
function holdSend() {
  let finish: () => void = () => {};
  mocks.sendFollowUpPrompt.mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve({ status: 'queued', messageId: STORED_PROMPT.id });
    })
  );
  return () => act(async () => finish());
}

describe('ProjectMessageView: a repeated message between two replies', { timeout: 20_000 }, () => {
  beforeEach(() => {
    // The reveal starts its clock from performance.now() and advances on frame timestamps. jsdom
    // stamps frames from a different origin (hundreds of ms apart), which stalls typing. Browsers
    // share one origin, so stamp frames from performance.now() here too.
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) =>
      window.setTimeout(() => callback(performance.now()), 16)
    );
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => window.clearTimeout(id));
    // A loaded CI runner can still take more than the default second to type a reply.
    configure({ asyncUtilTimeout: 5_000 });
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    mocks.sendFollowUpPrompt.mockReset();
  });

  afterEach(() => {
    configure({ asyncUtilTimeout: 1_000 });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows the message on a page that is only watching the chat', async () => {
    const chat = await openChat();
    expect(chat.bubbles()).toEqual(LOADED_BUBBLES);

    await chat.userMessage();
    await chat.reply();

    await expectSeparateReplies(chat);
  });

  it('shows the message on the page that sent it, through its optimistic row', async () => {
    const chat = await openChat();
    // Hold the send open, so the server's frames arrive while the request is in flight, as
    // they do in production: the prompt is accepted and broadcast before the POST returns.
    const finishSend = holdSend();
    await sendPrompt(chat, PROMPT);
    // The optimistic row is on screen before the server says anything.
    await waitFor(() => expect(chat.bubbles()).toEqual([...LOADED_BUBBLES, PROMPT]));
    expect(chat.userRowIds().filter((id) => id.startsWith('optimistic-'))).toHaveLength(1);

    await chat.userMessage();
    // The stored row takes the optimistic row's place: still one bubble for the message.
    await waitFor(() => expect(new Set(chat.userRowIds())).toEqual(new Set(['u1', 'u2', 'u3'])));
    expect(chat.bubbles()).toEqual([...LOADED_BUBBLES, PROMPT]);
    await chat.reply();
    await finishSend();

    await expectSeparateReplies(chat);
  });

  it('shows a sent message once when a reconnect reads it before the socket says so', async () => {
    const chat = await openChat();
    const finishSend = holdSend();
    await sendPrompt(chat, 'A brand new message');
    await waitFor(() => expect(chat.bubbles()).toEqual([...LOADED_BUBBLES, 'A brand new message']));

    // The socket drops before the server's frame for the message; the reconnect's read of the
    // newest window brings the stored row instead.
    mocks.getChatSession.mockResolvedValue(
      sessionDetail([...LOADED, row('u3', 'user', 'A brand new message', 5)])
    );
    await chat.reconnect();
    await finishSend();
    await chat.reply();

    await waitFor(() =>
      expect(chat.bubbles()).toEqual([...LOADED_BUBBLES, 'A brand new message', SHORT_REPLY])
    );
    // A later read of the same window must not bring the optimistic row back either.
    await chat.reconnect();
    await waitFor(() =>
      expect(chat.bubbles()).toEqual([...LOADED_BUBBLES, 'A brand new message', SHORT_REPLY])
    );
  });

  it('shows a repeated sent message once when a reconnect reads it', async () => {
    const chat = await openChat();
    const finishSend = holdSend();
    await sendPrompt(chat, PROMPT);
    await waitFor(() => expect(chat.bubbles()).toEqual([...LOADED_BUBBLES, PROMPT]));

    mocks.getChatSession.mockResolvedValue(sessionDetail([...LOADED, STORED_PROMPT]));
    await chat.reconnect();
    await finishSend();
    await chat.reply();

    await expectSeparateReplies(chat);
  });

  it('shows a sent message once when the stored row arrives in a gap read during the send', async () => {
    const chat = await openChat();
    // The reconnect's newest window starts past the loaded tail, so the page reads the gap
    // forward first. The person sends while that read is in flight, and the read brings the
    // stored row. Only the id the send returns can tell the optimistic row is that message:
    // the stored row is already loaded when the optimistic row joins the merge.
    let finishGapRead: () => void = () => {};
    const gapRead = new Promise((resolve) => {
      finishGapRead = () => resolve(sessionDetail([STORED_PROMPT]));
    });
    mocks.getChatSession.mockImplementation(
      (_projectId: string, _sessionId: string, options?: { after?: unknown }) =>
        options?.after
          ? gapRead
          : Promise.resolve(sessionDetail([STORED_PROMPT, row('a3', 'assistant', SHORT_REPLY, 6)]))
    );
    await chat.reconnect();
    await waitFor(() =>
      expect(mocks.getChatSession).toHaveBeenCalledWith(
        'proj-1',
        SESSION_ID,
        expect.objectContaining({ after: expect.anything() })
      )
    );
    const finishSend = holdSend();
    await sendPrompt(chat, PROMPT);
    await act(async () => {
      finishGapRead();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await finishSend();

    await expectSeparateReplies(chat);
    expect(chat.userRowIds().filter((id) => id.startsWith('optimistic-'))).toEqual([]);
  });

  it('shows a retried message once after the first send failed', async () => {
    const chat = await openChat();
    mocks.sendFollowUpPrompt.mockRejectedValue(new Error('network down'));
    await sendPrompt(chat, PROMPT);
    // The failed send leaves the text in the composer for a retry, not a bubble on screen.
    await waitFor(() => expect(chat.bubbles()).toEqual(LOADED_BUBBLES));
    expect(chat.container.querySelector('textarea')?.value).toBe(PROMPT);

    mocks.sendFollowUpPrompt.mockReset();
    const finishSend = holdSend();
    await sendPrompt(chat, PROMPT);
    await waitFor(() => expect(chat.bubbles()).toEqual([...LOADED_BUBBLES, PROMPT]));
    await chat.userMessage();
    await finishSend();
    await chat.reply();

    await expectSeparateReplies(chat);
  });

  it('keeps the replies apart when the reply arrives before the message frame', async () => {
    const chat = await openChat();

    await chat.reply();
    await chat.userMessage();

    await expectSeparateReplies(chat);
  });

  it('control: a reply with no message between shares the previous bubble', async () => {
    const chat = await openChat();

    await chat.reply();

    await waitFor(() =>
      expect(chat.bubbles()).toEqual([
        PROMPT,
        FIRST_REPLY,
        'Now explain the scheduler.',
        `${LONG_REPLY}${SHORT_REPLY}`,
      ])
    );
  });
});
