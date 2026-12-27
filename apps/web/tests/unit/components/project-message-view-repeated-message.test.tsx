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
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

async function openChat() {
  mocks.getChatSession.mockResolvedValue({
    session: {
      id: SESSION_ID,
      workspaceId: null,
      viewerAccess: 'owner',
      topic: 'Repeated message',
      status: 'active',
      messageCount: LOADED.length,
      startedAt: 1,
      endedAt: null,
      createdAt: 1,
    },
    messages: LOADED,
    hasMore: false,
    state: { activity: 'idle', activityAt: 1, promptStartedAt: null, statusError: null },
  });
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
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

  const deliver = async (frame: unknown) => {
    await act(async () => {
      socket.deliver(frame);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  return {
    container,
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

describe('ProjectMessageView: a repeated message between two replies', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    mocks.sendFollowUpPrompt.mockReset();
  });

  afterEach(() => {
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
    let finishSend: () => void = () => {};
    mocks.sendFollowUpPrompt.mockReturnValue(
      new Promise<void>((resolve) => {
        finishSend = resolve;
      })
    );

    const composer = chat.container.querySelector('textarea');
    if (!composer) throw new Error('the chat has no composer');
    fireEvent.change(composer, { target: { value: PROMPT } });
    await act(async () => {
      fireEvent.keyDown(composer, { key: 'Enter', ctrlKey: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.sendFollowUpPrompt).toHaveBeenCalledTimes(1);
    // The optimistic row is on screen before the server says anything.
    await waitFor(() => expect(chat.bubbles()).toEqual([...LOADED_BUBBLES, PROMPT]));

    await chat.userMessage();
    await waitFor(() => expect(chat.bubbles()).toEqual([...LOADED_BUBBLES, PROMPT]));
    await chat.reply();
    await act(async () => finishSend());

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
