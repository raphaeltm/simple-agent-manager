/**
 * Every shape of chat id SAM creates can hold a live chat socket. Sockets open through
 * `GET /api/projects/:projectId/sessions/ws` with a real session cookie, and agent output arrives
 * through the authenticated workspace callback route, so admission, the hibernation tag, the merge
 * gate and the broadcast all run as deployed.
 *
 * Trigger and workflow chats are named `chat_<execution id>`, not a UUID. The upgrade used to
 * answer 400 for them. ULIDs are upper case, so lower-casing one opens a socket that receives
 * nothing: the delivery cases assert a received frame, not only the 101.
 */
import { projectDataPorts } from '@simple-agent-manager/project-data/internal/do/ports';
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
import { seedSignedInUser, seedUser } from './helpers/seed-d1';

afterEach(() => vi.restoreAllMocks());

/** The default 1 s is short for a frame that crosses the callback route on a loaded CI runner. */
const eventually = (assertion: () => void) => vi.waitFor(assertion, { timeout: 10_000 });

type Frame = { type: string; payload: Record<string, unknown> };

/** The capabilities the web client declares; a socket that omits one is a legacy tab for it. */
const APPEND = { messageAppend: 'message-append-v1' };
const TOOL_REPLACE = { toolReplace: 'tool-replace-v1' };
const CAPABLE = { ...APPEND, ...TOOL_REPLACE };

function upgrade(
  f: Startup,
  cookie: string,
  sessionId: string,
  capabilities: Record<string, string> = CAPABLE
) {
  const params = new URLSearchParams({ sessionId, ...capabilities });
  return SELF.fetch(
    `https://api.test.example.com/api/projects/${f.project}/sessions/ws?${params}`,
    { headers: { Upgrade: 'websocket', Cookie: cookie } }
  );
}

async function openSocket(
  f: Startup,
  cookie: string,
  sessionId: string,
  capabilities: Record<string, string> = CAPABLE
) {
  const response = await upgrade(f, cookie, sessionId, capabilities);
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

const TOOL_MERGE = {
  enabled: false,
  toolUpdatesEnabled: true,
  maxRowBytes: 65536,
  recentIds: 200,
};

/** One tool call reported twice, as an agent does: `pending`, then `completed`. */
async function toolCall(f: Startup, id: string, sequence: number) {
  for (const [index, status] of ['pending', 'completed'].entries()) {
    const row = {
      messageId: `${f.prefix}-${id}-${index}`,
      sessionId: f.session,
      role: 'tool',
      content: `${id} ${status}`,
      timestamp: f.now,
      sequence: sequence + index,
      toolMetadata: JSON.stringify({ toolCallId: id, title: id, kind: 'execute', status }),
    };
    await deliver(f, [row]);
  }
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
    await eventually(() => expect(framesOf(chat, 'messages.batch')).toHaveLength(1));
    await deliver(f, chunks(f, ['three ', 'four'], 3, 'b'));
    await eventually(() => expect(framesOf(chat, 'message.append')).toHaveLength(1));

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
      const legacy = await openSocket(f, cookie, requested(f.session), TOOL_REPLACE);
      await deliver(f, chunks(f, ['one ', 'two ']));
      await deliver(f, chunks(f, ['three ', 'four'], 3, 'b'));
      await eventually(() => expect(framesOf(legacy, 'messages.batch')).toHaveLength(2));
      expect(await contents(f)).toEqual(['one ', 'two ', 'three ', 'four']);
      expect(framesOf(legacy, 'message.append')).toEqual([]);
      legacy.ws.close(1000);
    }
  );

  it.each(SHAPES)(
    '%s: a socket that cannot replace tool rows switches tool merging off for its session',
    async (_name, stored, requested) => {
      const f = await startup(stored());
      vi.mocked(projectDataPorts().operations.messageMergeConfig!).mockResolvedValue(TOOL_MERGE);
      const cookie = await seedSignedInUser(f.user);
      // Control: with only a capable socket open, a tool call's updates merge into one row.
      const capable = await openSocket(f, cookie, requested(f.session));
      await toolCall(f, 'first', 1);
      expect(await contents(f)).toEqual(['first completed']);
      // Closed again before the next output, so only the seal made at admission can explain it.
      const legacy = await openSocket(f, cookie, requested(f.session), APPEND);
      const closed = new Promise((resolve) => legacy.ws.addEventListener('close', resolve));
      legacy.ws.close(1000);
      await closed;
      await toolCall(f, 'second', 3);
      expect(await contents(f)).toEqual(['first completed', 'second pending', 'second completed']);
      capable.ws.close(1000);

      // Open before any output: admission has nothing to seal, so the ingest check must find it.
      const g = await startup(stored());
      vi.mocked(projectDataPorts().operations.messageMergeConfig!).mockResolvedValue(TOOL_MERGE);
      const early = await openSocket(
        g,
        await seedSignedInUser(g.user),
        requested(g.session),
        APPEND
      );
      await toolCall(g, 'only', 1);
      expect(await contents(g)).toEqual(['only pending', 'only completed']);
      early.ws.close(1000);
    }
  );

  it('refuses a chat_ socket without a session or project membership', async () => {
    const f = await startup(ulidChatId());
    const outsider = `${f.prefix}-outsider`;
    await seedUser(outsider);
    expect((await upgrade(f, '', f.session)).status).toBe(401);
    expect((await upgrade(f, await seedSignedInUser(outsider), f.session)).status).toBe(404);
    // Control: the same chat opens for a member.
    const member = await openSocket(f, await seedSignedInUser(f.user), f.session);
    member.ws.close(1000);
  });

  it("another project's chat_ id opens a socket that never receives that chat", async () => {
    const theirs = await startup(ulidChatId());
    const own = await startup(ulidChatId());
    const snoop = await openSocket(own, await seedSignedInUser(own.user), theirs.session);
    const member = await openSocket(theirs, await seedSignedInUser(theirs.user), theirs.session);
    await deliver(theirs, chunks(theirs, ['private']));
    await eventually(() => expect(framesOf(member, 'messages.batch')).toHaveLength(1));
    // Liveness for the snooping socket: it hears its own project's activity and nothing else.
    await own.stub.recordActivityEvent('test.liveness', 'user', own.user, null, null, null, null);
    await eventually(() =>
      expect(framesOf(snoop, 'activity.new').at(-1)?.payload).toMatchObject({
        eventType: 'test.liveness',
      })
    );
    expect(JSON.stringify(snoop.frames)).not.toContain('private');
    expect(framesOf(snoop, 'messages.batch')).toEqual([]);
    snoop.ws.close(1000);
    member.ws.close(1000);
  });

  it('a chat_ socket receives only its own chat, and reconnects after a dropped connection', async () => {
    const f = await startup(ulidChatId());
    const cookie = await seedSignedInUser(f.user);
    const other = await f.stub.createSession(f.workspace, 'Other', null, null, ulidChatId());
    const own = await openSocket(f, cookie, f.session);
    const others = await openSocket(f, cookie, other);
    await deliver(f, chunks(f, ['one']));
    await eventually(() => expect(framesOf(own, 'messages.batch')).toHaveLength(1));
    // Liveness for the other chat's socket, so its missing transcript frame means "not sent".
    await f.stub.updateSessionTopic(other, 'Renamed');
    await eventually(() => expect(framesOf(others, 'session.updated')).toHaveLength(1));
    expect(framesOf(others, 'messages.batch')).toEqual([]);
    expect(framesOf(own, 'session.updated')).toEqual([]);

    own.ws.close(4000);
    const again = await openSocket(f, cookie, f.session);
    await deliver(f, chunks(f, [' two'], 2, 'b'));
    await eventually(() => expect(framesOf(again, 'message.append')).toHaveLength(1));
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
