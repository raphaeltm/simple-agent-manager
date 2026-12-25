/**
 * Every shape of chat id SAM creates can hold a live chat socket. Sockets open through
 * `GET /api/projects/:projectId/sessions/ws` with a real session cookie, and agent output arrives
 * through the authenticated workspace callback route, so admission, the hibernation tag, the merge
 * gate and the broadcast all run as deployed.
 *
 * Trigger and workflow chats are named `chat_<execution id>`, not a UUID. The upgrade used to
 * answer 400 for them. ULIDs are upper case, so lower-casing one opens a socket that receives
 * nothing: each case below asserts a delivered frame, not only the 101.
 */
import { SELF } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ulid } from '../../src/lib/ulid';
import { reservedIdentitiesForTriggerExecution } from '../../src/services/reserved-task-submission';
import {
  chunks,
  contents,
  deliver,
  type Startup,
  startup,
} from './helpers/merge-reporter-workspace';
import { seedSignedInUser } from './helpers/seed-d1';

afterEach(() => vi.restoreAllMocks());

type Frame = { type: string; payload: Record<string, unknown> };

function upgrade(f: Startup, cookie: string, sessionId: string, capable = true) {
  const params = new URLSearchParams({ sessionId, toolReplace: 'tool-replace-v1' });
  if (capable) params.set('messageAppend', 'message-append-v1');
  return SELF.fetch(
    `https://api.test.example.com/api/projects/${f.project}/sessions/ws?${params}`,
    { headers: { Upgrade: 'websocket', Cookie: cookie } }
  );
}

async function openSocket(f: Startup, cookie: string, sessionId: string, capable = true) {
  const response = await upgrade(f, cookie, sessionId, capable);
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  ws.accept();
  const frames: Frame[] = [];
  ws.addEventListener('message', (event) => {
    frames.push(JSON.parse(event.data as string) as Frame);
  });
  return { ws, frames };
}

function framesOf(socket: { frames: Frame[] }, type: string): Frame[] {
  return socket.frames.filter((frame) => frame.type === type);
}

const cronChatId = () =>
  reservedIdentitiesForTriggerExecution(
    `cron-${Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('')}`
  ).chatSessionId;
const ulidChatId = () => reservedIdentitiesForTriggerExecution(ulid()).chatSessionId;

/** [case, id the chat is stored under, spelling the client requests] */
const SHAPES: Array<[string, () => string | null, (stored: string) => string]> = [
  ['a generated UUID', () => null, (id) => id],
  ['an upper-case spelling of a UUID', () => null, (id) => id.toUpperCase()],
  ['chat_<ULID> (webhook, workflow)', ulidChatId, (id) => id],
  ['chat_cron-<sha256> (schedule)', cronChatId, (id) => id],
  ['a bare ULID', () => ulid(), (id) => id],
];

describe('chat socket session ids', () => {
  it.each(SHAPES)('%s: receives saved messages and appends', async (_name, stored, requested) => {
    const f = await startup(stored());
    const chat = await openSocket(f, await seedSignedInUser(f.user), requested(f.session));

    await deliver(f, chunks(f, ['one ', 'two ']));
    await vi.waitFor(() => expect(framesOf(chat, 'messages.batch')).toHaveLength(1));
    await deliver(f, chunks(f, ['three ', 'four'], 3, 'b'));
    await vi.waitFor(() => expect(framesOf(chat, 'message.append')).toHaveLength(1));

    expect(framesOf(chat, 'messages.batch')[0]!.payload).toMatchObject({
      sessionId: f.session,
      messages: [{ content: 'one two ' }],
    });
    expect(framesOf(chat, 'message.append')[0]!.payload).toMatchObject({
      sessionId: f.session,
      content: 'three four',
    });
    chat.ws.close(1000);
  });

  it.each(SHAPES)(
    '%s: a legacy socket switches merging off for its session',
    async (_name, stored, requested) => {
      const f = await startup(stored());
      const cookie = await seedSignedInUser(f.user);
      const legacy = await openSocket(f, cookie, requested(f.session), false);
      await deliver(f, chunks(f, ['one ', 'two ']));
      await deliver(f, chunks(f, ['three ', 'four'], 3, 'b'));
      await vi.waitFor(() => expect(framesOf(legacy, 'messages.batch')).toHaveLength(2));
      expect(await contents(f)).toEqual(['one ', 'two ', 'three ', 'four']);
      expect(framesOf(legacy, 'message.append')).toEqual([]);
      legacy.ws.close(1000);
    }
  );

  it('a chat_ socket receives only its own chat, and reconnects after a dropped connection', async () => {
    const f = await startup(ulidChatId());
    const cookie = await seedSignedInUser(f.user);
    const other = await f.stub.createSession(f.workspace, 'Other', null, null, ulidChatId());
    const own = await openSocket(f, cookie, f.session);
    const others = await openSocket(f, cookie, other);
    await deliver(f, chunks(f, ['one']));
    await vi.waitFor(() => expect(framesOf(own, 'messages.batch')).toHaveLength(1));
    // Liveness for the other chat's socket, so its missing transcript frame means "not sent".
    await f.stub.updateSessionTopic(other, 'Renamed');
    await vi.waitFor(() => expect(framesOf(others, 'session.updated')).toHaveLength(1));
    expect(framesOf(others, 'messages.batch')).toEqual([]);

    own.ws.close(4000);
    const again = await openSocket(f, cookie, f.session);
    await deliver(f, chunks(f, [' two'], 2, 'b'));
    await vi.waitFor(() => expect(framesOf(again, 'message.append')).toHaveLength(1));
    others.ws.close(1000);
    again.ws.close(1000);
  });

  it('refuses malformed ids and accepts the longest allowed one', async () => {
    const f = await startup();
    const cookie = await seedSignedInUser(f.user);
    const malformed = [
      '../../x',
      'chat_a b',
      'chat_a/b',
      'session:chat_a',
      'chat_\u00e9',
      'chat_a\n',
      ' ',
      'x'.repeat(201),
    ];
    for (const id of malformed) {
      const response = await upgrade(f, cookie, id);
      expect([id, response.status, await response.text()]).toEqual([
        id,
        400,
        'Invalid sessionId format',
      ]);
    }
    // The hibernation tag for the longest id fits the platform's limit; workerd accepts it.
    const longest = await openSocket(f, cookie, 'x'.repeat(200));
    longest.ws.close(1000);
  });
});
