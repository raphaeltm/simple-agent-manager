/**
 * A reply that is already on screen must stay on screen while the agent adds to it.
 *
 * It used to collapse and be typed out again from its first character, at a fixed pace slower
 * than agents write, every time a chunk arrived after the agent had last been reported as
 * `prompting`: on opening a chat mid-reply, after a reconnect, and about once a minute in a long
 * turn. These tests push the frames the server sends through the real socket hook into the real
 * message bubble, and own the animation frames, so each one can look at the screen before the
 * first frame runs.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getChatSession: vi.fn() }));

vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/api')>()),
  getChatSession: mocks.getChatSession,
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

const SESSION_ID = 'sess-reveal';
const SENTENCE = 'The scheduler reads the reservation before it places the workspace. ';
/** About what one batch holds: the VM agent sends every 2 s, agents write ~300 characters/s. */
const CHUNK = SENTENCE.repeat(9).trim();
/** The reveal finishes a batch in about a second; allow a little more for step rounding. */
const ONE_BATCH_MS = 1_200;

function installFrames() {
  let now = 1_000;
  let nextId = 1;
  const queue = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    queue.set(nextId, callback);
    return nextId++;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => void queue.delete(id));
  return (ms: number) => {
    for (const end = now + ms; now < end;) {
      now += 16;
      const due = [...queue.values()];
      queue.clear();
      act(() => due.forEach((callback) => callback(now)));
    }
  };
}

/** Opens the chat on a reply that already holds `shown`, with its socket connected. */
async function openChat(shown: string) {
  mocks.getChatSession.mockResolvedValue({
    session: {
      id: SESSION_ID,
      workspaceId: null,
      topic: 'Live reply',
      status: 'active',
      messageCount: 1,
      startedAt: 1,
      endedAt: null,
      createdAt: 1,
    },
    messages: [
      {
        id: 'reply',
        sessionId: SESSION_ID,
        role: 'assistant',
        content: shown,
        toolMetadata: null,
        createdAt: 1_000,
        sequence: 1,
      },
    ],
    hasMore: false,
    state: { activity: 'prompting', activityAt: 1, promptStartedAt: 1, statusError: null },
  });
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ProjectMessageView projectId="proj-1" sessionId={SESSION_ID} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  await waitFor(() => expect(container.querySelector('.prose')).not.toBeNull());
  const socket = await waitFor(() => {
    const found = FakeWebSocket.instances.findLast((ws) => ws.url.includes(SESSION_ID));
    if (!found) throw new Error('the chat has not opened its socket');
    return found;
  });
  await act(async () => socket.open());

  let length = shown.length;
  return {
    text: () => container.querySelector('.prose')?.textContent ?? '',
    prose: () => container.querySelector('.prose') as HTMLElement,
    append: async (content: string) => {
      const offset = length;
      length += content.length;
      const payload = { id: 'reply', sessionId: SESSION_ID, content, offset, revision: length };
      await act(async () => {
        socket.deliver({ type: 'message.append', payload });
        // The query cache tells the chat about the new text in the next task.
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
    reportPrompting: () =>
      act(() =>
        socket.deliver({
          type: 'session.activity',
          payload: { sessionId: SESSION_ID, activity: 'prompting', promptStartedAt: 1 },
        })
      ),
  };
}

describe('ProjectMessageView: a chunk for a reply that is on screen', () => {
  let runFrames: (ms: number) => void;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    runFrames = installFrames();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps the shown text and types only the new text, within about a second', async () => {
    const shown = SENTENCE.repeat(70).trim();
    const chat = await openChat(shown);
    expect(chat.text()).toBe(shown);

    await chat.append(` ${CHUNK}`);
    // Before any frame: nothing was taken away, and the new text is not there yet.
    expect(chat.text()).toBe(shown);

    runFrames(300);
    expect(chat.text().length).toBeGreaterThan(shown.length);
    expect(chat.text().length).toBeLessThan(shown.length + CHUNK.length);

    runFrames(ONE_BATCH_MS - 300);
    expect(chat.text()).toBe(`${shown} ${CHUNK}`);
  });

  it('keeps the shown text when the agent is reported as prompting again mid-reply', async () => {
    const chat = await openChat('Looking.');
    await chat.append(` ${CHUNK}`);
    runFrames(ONE_BATCH_MS);
    const shown = `Looking. ${CHUNK}`;
    expect(chat.text()).toBe(shown);

    chat.reportPrompting();
    await chat.append(` ${CHUNK}`);
    expect(chat.text()).toBe(shown);

    runFrames(ONE_BATCH_MS);
    expect(chat.text()).toBe(`${shown} ${CHUNK}`);
  });

  it('keeps up with an agent that writes faster than the normal typing pace', async () => {
    const chat = await openChat('Looking.');
    let received = 'Looking.';
    for (let batch = 0; batch < 5; batch++) {
      await chat.append(` ${CHUNK}`);
      received += ` ${CHUNK}`;
      runFrames(2_000);
      expect(chat.text()).toBe(received);
    }
  });

  it('keeps the paragraph a reader has selected while the reply grows', async () => {
    const chat = await openChat(`${SENTENCE.trim()}\n\nSecond paragraph.`);
    const paragraph = chat.prose().querySelector('p');
    const selection = window.getSelection()!;
    selection.selectAllChildren(paragraph!);

    await chat.append(` ${CHUNK}`);
    runFrames(ONE_BATCH_MS);
    chat.reportPrompting();

    expect(chat.text()).toContain(CHUNK);
    expect(chat.prose().querySelector('p')).toBe(paragraph);
    expect(selection.toString()).toBe(SENTENCE.trim());
  });
});
