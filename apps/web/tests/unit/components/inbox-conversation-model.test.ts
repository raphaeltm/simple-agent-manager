import {
  ATTACHED_FILES_SECTION_END,
  ATTACHED_FILES_SECTION_START,
  type InboxConversation,
  type InboxItem,
  type InboxItemUpdateNote,
} from '@simple-agent-manager/shared';
import { describe, expect, it } from 'vitest';

import {
  conversationEntries,
  fileCountLabel,
  fileEntryKey,
  latestAgentEntryKey,
  newSinceReplyKey,
  nextConversationCursor,
  openingEntryKey,
  replierName,
  replyDisplayText,
  rowReplyHint,
  threadStatusLine,
  updateNoteSummary,
} from '../../../src/components/inbox/inbox-conversation-model';
import {
  agentStateLong,
  agentStateShort,
  isPausedOnItem,
} from '../../../src/components/inbox/inbox-model';

const page = (overrides: Partial<InboxConversation> = {}): InboxConversation => ({
  replies: [],
  responses: [],
  updates: [],
  nextUpdateCursor: null,
  nextReplyCursor: null,
  nextResponseCursor: null,
  hasMore: false,
  ...overrides,
});
const reply = (id: string, createdAt: number, content = id, userId = 'u1') => ({
  id,
  content,
  createdAt,
  userId,
  attachments: [],
});
const response = (id: string, createdAt: number) => ({
  id,
  itemId: 'q',
  author: { kind: 'agent' as const, id: 'a' },
  body: id,
  status: 'open' as const,
  createdAt,
  updatedAt: createdAt,
  replies: [],
  links: [],
});
const update = (
  id: string,
  createdAt: number,
  overrides: Partial<InboxItemUpdateNote> = {}
): InboxItemUpdateNote => ({
  id,
  createdAt,
  titleChanged: false,
  textChanged: false,
  addedLinks: [],
  removedLinkCount: 0,
  note: null,
  ...overrides,
});

describe('conversationEntries', () => {
  it('merges pages in time order and keeps one copy of a turn read twice', () => {
    const entries = conversationEntries([
      page({ replies: [reply('r2', 30)], responses: [response('c1', 20)] }),
      null,
      // A later page walks back through replies and forward through responses.
      page({ replies: [reply('r1', 10), reply('r2', 30)], responses: [response('c2', 40)] }),
    ]);
    expect(entries.map((entry) => entry.id)).toEqual(['r1', 'c1', 'r2', 'c2']);
    expect(latestAgentEntryKey(entries)).toBe('response:c2');
  });

  it('skips malformed turns and has no latest response without one', () => {
    const entries = conversationEntries([
      page({ replies: [reply('ok', 1), { id: 3 } as never], responses: [{} as never] }),
    ]);
    expect(entries.map((entry) => entry.id)).toEqual(['ok']);
    expect(latestAgentEntryKey(entries)).toBeNull();
  });

  it('places update notes by their own time and keeps one copy of a note read on two pages', () => {
    const entries = conversationEntries([
      page({
        replies: [reply('r1', 20)],
        responses: [response('c1', 10)],
        updates: [update('u1', 30)],
      }),
      // Every response page carries the item's notes again.
      page({ responses: [response('c2', 25)], updates: [update('u1', 30), update('u2', 40)] }),
    ]);
    expect(entries.map((entry) => `${entry.kind}:${entry.id}`)).toEqual([
      'response:c1',
      'reply:r1',
      'response:c2',
      'update:u1',
      'update:u2',
    ]);
    // The newest agent turn is the note, so it carries the answer controls.
    expect(latestAgentEntryKey(entries)).toBe('update:u2');
  });

  it('keeps the links of a response and skips a malformed update note', () => {
    const entries = conversationEntries([
      page({
        responses: [
          { ...response('c1', 10), links: [{ kind: 'file', id: 'F1', label: 'Report' }] },
          // A response read from an older server has no links field.
          { ...response('c2', 20), links: undefined as never },
        ],
        updates: [{ id: 7 } as never, update('u1', 30)],
      }),
    ]);
    expect(entries).toEqual([
      expect.objectContaining({ id: 'c1', links: [{ kind: 'file', id: 'F1', label: 'Report' }] }),
      expect.objectContaining({ id: 'c2', links: [] }),
      expect.objectContaining({ kind: 'update', id: 'u1' }),
    ]);
  });
});

describe('openingEntryKey', () => {
  it('opens at the first thing the agent did since the last reply', () => {
    const entries = conversationEntries([
      page({
        replies: [reply('r1', 10), reply('r2', 30)],
        responses: [response('c0', 20), response('c1', 40), response('c2', 60)],
        updates: [update('u1', 50)],
      }),
    ]);
    expect(openingEntryKey(entries, 'u1')).toBe('response:c1');
    // The controls are still on the newest agent turn.
    expect(latestAgentEntryKey(entries)).toBe('response:c2');
  });

  it('opens at an update note when that is the first thing since the reply', () => {
    const entries = conversationEntries([
      page({
        replies: [reply('r1', 10)],
        responses: [response('c1', 40)],
        updates: [update('u1', 20)],
      }),
    ]);
    expect(openingEntryKey(entries, 'u1')).toBe('update:u1');
  });

  it('opens at the reply itself while the agent has done nothing since', () => {
    const entries = conversationEntries([
      page({ replies: [reply('r1', 30)], responses: [response('c1', 10)] }),
    ]);
    expect(openingEntryKey(entries, 'u1')).toBe('reply:r1');
  });

  it('opens at the newest agent turn when nobody has replied, and at the ask when empty', () => {
    const entries = conversationEntries([
      page({ responses: [response('c1', 10)], updates: [update('u1', 20)] }),
    ]);
    expect(openingEntryKey(entries, 'u1')).toBe('update:u1');
    expect(openingEntryKey([], 'u1')).toBeNull();
  });

  it('uses the item’s last reply time when that reply is on a page not read yet', () => {
    const entries = conversationEntries([
      page({ responses: [response('c0', 20), response('c1', 40), response('c2', 60)] }),
    ]);
    // The reply at 30 is not among the entries: c1 is still the first thing since it, whether
    // the reply was the reader's own or a teammate's.
    expect(openingEntryKey(entries, 'u1', { userId: 'u1', at: 30 })).toBe('response:c1');
    expect(openingEntryKey(entries, 'u1', { userId: 'u2', at: 30 })).toBe('response:c1');
    // Nothing since the reply: the newest turn, as when nobody has replied.
    expect(openingEntryKey(entries, 'u1', { userId: 'u1', at: 70 })).toBe('response:c2');
    // A reply that was read decides, whatever the item says.
    const withReply = conversationEntries([
      page({ replies: [reply('r1', 50)], responses: [response('c1', 40), response('c2', 60)] }),
    ]);
    expect(openingEntryKey(withReply, 'u1', { userId: 'u1', at: 30 })).toBe('response:c2');
  });

  it('opens at the "New since your reply" line whenever there is one', () => {
    // A teammate's older reply is on the page; the reader's own, newer one is not read yet.
    const entries = conversationEntries([
      page({
        replies: [{ ...reply('r1', 20), userId: 'u2' }],
        responses: [response('c1', 30), response('c2', 60)],
      }),
    ]);
    const mark = { userId: 'u1', at: 50 };
    expect(newSinceReplyKey(entries, 'u1', mark)).toBe('response:c2');
    expect(openingEntryKey(entries, 'u1', mark)).toBe('response:c2');
  });

  it('counts from the reader’s own last reply, not a teammate’s later one', () => {
    const entries = conversationEntries([
      page({
        replies: [reply('mine', 10), reply('theirs', 40, 'theirs', 'u2')],
        responses: [response('c1', 20), response('c2', 50)],
      }),
    ]);
    // What the agent did since I replied starts at c1, before my teammate's reply.
    expect(openingEntryKey(entries, 'u1')).toBe('response:c1');
    // My teammate replied last: for them only c2 is new.
    expect(openingEntryKey(entries, 'u2')).toBe('response:c2');
  });

  it('starts a reader who has not replied from the last reply anyone sent', () => {
    const entries = conversationEntries([
      page({
        replies: [reply('r1', 10), reply('r2', 30, 'r2', 'u2')],
        responses: [response('c1', 20), response('c2', 40)],
      }),
    ]);
    expect(openingEntryKey(entries, 'someone-else')).toBe('response:c2');
  });
});

describe('update notes', () => {
  it('says what changed and what was added, counting files apart from other links', () => {
    expect(
      updateNoteSummary(
        update('u', 1, {
          titleChanged: true,
          textChanged: true,
          addedLinks: [
            { kind: 'file', id: 'F1', label: null },
            { kind: 'file', id: 'F2', label: null },
            { kind: 'pr', id: 'https://github.com/o/r/pull/1', label: null },
          ],
          removedLinkCount: 1,
        })
      )
    ).toBe('Changed the title and the text. Added 2 files and 1 link. Removed 1 link.');
    expect(
      updateNoteSummary(update('u', 1, { addedLinks: [{ kind: 'file', id: 'F1', label: null }] }))
    ).toBe('Added 1 file.');
    expect(updateNoteSummary(update('u', 1, { textChanged: true }))).toBe('Changed the text.');
  });

  it('says so when an edit changed nothing a reader can see', () => {
    expect(updateNoteSummary(update('u', 1))).toBe('No change to its title, text or links.');
  });
});

describe('nextConversationCursor', () => {
  it('advances only the streams that have a cursor', () => {
    expect(nextConversationCursor(page({ nextResponseCursor: 0 }))).toEqual({ responseCursor: 0 });
    expect(nextConversationCursor(page({ nextReplyCursor: 'abc' }))).toEqual({
      replyCursor: 'abc',
    });
    expect(nextConversationCursor(page({ nextReplyCursor: 'abc', nextResponseCursor: 4 }))).toEqual(
      { replyCursor: 'abc', responseCursor: 4 }
    );
    expect(nextConversationCursor(page())).toBeNull();
    expect(nextConversationCursor(null)).toBeNull();
  });

  it('carries the update-note cursor, alone or beside the others', () => {
    expect(nextConversationCursor(page({ nextUpdateCursor: '50:u1' }))).toEqual({
      updateCursor: '50:u1',
    });
    expect(
      nextConversationCursor(
        page({ nextReplyCursor: 'abc', nextResponseCursor: 4, nextUpdateCursor: '50:u1' })
      )
    ).toEqual({ replyCursor: 'abc', responseCursor: 4, updateCursor: '50:u1' });
  });
});

describe('newSinceReplyKey', () => {
  it('marks the first agent turn after the reader’s own last reply', () => {
    const entries = conversationEntries([
      page({
        replies: [reply('r1', 10), reply('r2', 30)],
        responses: [response('c0', 20), response('c1', 40), response('c2', 60)],
        updates: [update('u1', 35)],
      }),
    ]);
    expect(newSinceReplyKey(entries, 'u1')).toBe('update:u1');
  });

  it('marks nothing while the agent has done nothing since, or when the reader never replied', () => {
    const waiting = conversationEntries([
      page({ replies: [reply('r1', 30)], responses: [response('c1', 10)] }),
    ]);
    expect(newSinceReplyKey(waiting, 'u1')).toBeNull();
    // A teammate replied; this reader did not. Nothing is "since your reply".
    const teammate = conversationEntries([
      page({ replies: [reply('r1', 10, 'r1', 'u2')], responses: [response('c1', 20)] }),
    ]);
    expect(newSinceReplyKey(teammate, 'u1')).toBeNull();
    expect(newSinceReplyKey(teammate, 'u2')).toBe('response:c1');
    expect(newSinceReplyKey([], 'u1')).toBeNull();
  });

  it('counts from the reader’s reply, not a teammate’s later one', () => {
    const entries = conversationEntries([
      page({
        replies: [reply('mine', 10), reply('theirs', 40, 'theirs', 'u2')],
        responses: [response('c1', 20), response('c2', 50)],
      }),
    ]);
    expect(newSinceReplyKey(entries, 'u1')).toBe('response:c1');
    expect(newSinceReplyKey(entries, 'u2')).toBe('response:c2');
  });

  it('uses the item’s record of its latest reply when that reply is on a page not read yet', () => {
    const entries = conversationEntries([
      page({ responses: [response('c0', 20), response('c1', 40), response('c2', 60)] }),
    ]);
    expect(newSinceReplyKey(entries, 'u1', { userId: 'u1', at: 30 })).toBe('response:c1');
    // The latest reply is someone else's: it says nothing about this reader's reply.
    expect(newSinceReplyKey(entries, 'u1', { userId: 'u2', at: 30 })).toBeNull();
    // Nothing after it yet.
    expect(newSinceReplyKey(entries, 'u1', { userId: 'u1', at: 70 })).toBeNull();
  });
});

describe('threadStatusLine', () => {
  const latest = (deliveryState: 'pending' | 'failed' | null) => ({
    userId: 'u1',
    name: 'Me',
    messageId: 'm1',
    repliedAt: '2026-11-20T10:00:00Z',
    deliveryState,
  });
  const afterReply = conversationEntries([
    page({ replies: [reply('r1', 30)], responses: [response('c1', 10)] }),
  ]);
  const agentActedSince = conversationEntries([
    page({ replies: [reply('r1', 30)], responses: [response('c1', 40)] }),
  ]);

  const status = (
    item: Parameters<typeof threadStatusLine>[0],
    entries: Parameters<typeof threadStatusLine>[1],
    viewerId = 'u1'
  ) => threadStatusLine(item, entries, viewerId);
  const onlyAReply = conversationEntries([page({ replies: [reply('r1', 30)] })]);

  it('says the item is with the agent until it responds', () => {
    expect(status({ latestReply: latest(null), withAgent: true }, onlyAReply)).toEqual({
      tone: 'working',
      text: 'With the agent. It has not responded yet.',
    });
  });

  it('names the latest reply once the agent has responded before, earlier or since', () => {
    // "It has not responded yet" would read as false under a response on the same screen.
    for (const entries of [afterReply, agentActedSince])
      expect(status({ latestReply: latest(null), withAgent: true }, entries)).toEqual({
        tone: 'working',
        text: 'With the agent. It has not responded to the latest reply yet.',
      });
  });

  it('says nothing when nobody replied or the item is back from the agent', () => {
    expect(status({ latestReply: undefined, withAgent: true }, afterReply)).toBeNull();
    expect(status({ latestReply: latest(null), withAgent: false }, agentActedSince)).toBeNull();
  });

  it('reports a reply that is still being delivered, as work in progress', () => {
    const item = { latestReply: latest('pending'), withAgent: true };
    expect(status(item, afterReply)).toEqual({ tone: 'working', text: 'Delivering your reply…' });
    // A teammate reads about the reply, not about theirs.
    expect(status(item, afterReply, 'u2')).toEqual({
      tone: 'working',
      text: 'Delivering the reply…',
    });
  });

  it('reports a reply that may not have reached the agent as something to look into', () => {
    expect(status({ latestReply: latest('pending'), withAgent: false }, afterReply)).toEqual({
      tone: 'problem',
      text: 'Reply not yet delivered. Open the chat to check.',
    });
    expect(status({ latestReply: latest('failed'), withAgent: true }, afterReply)).toEqual({
      tone: 'problem',
      text: 'Reply delivery not confirmed. Open the chat to check before resending.',
    });
  });
});

describe('files of an item', () => {
  const link = { kind: 'file' as const, id: 'F1', label: null };
  it('names the turn a file is shown in, and the ask as null', () => {
    expect(fileEntryKey({ source: { kind: 'response', threadId: 'c1' } })).toBe('response:c1');
    expect(fileEntryKey({ source: { kind: 'update', noteId: 'u1' } })).toBe('update:u1');
    expect(fileEntryKey({ source: { kind: 'ask' } })).toBeNull();
    // A reader without the conversation has only the ask on the page: an update's file is on
    // it, a response's file is nowhere they can be taken.
    expect(fileEntryKey({ source: { kind: 'response', threadId: 'c1' } }, false)).toBeUndefined();
    expect(fileEntryKey({ source: { kind: 'update', noteId: 'u1' } }, false)).toBeNull();
    expect(fileEntryKey({ source: { kind: 'ask' } }, false)).toBeNull();
    // The same keys the conversation gives its turns.
    const entries = conversationEntries([
      page({
        responses: [{ ...response('c1', 10), links: [link] }],
        updates: [update('u1', 20, { addedLinks: [link] })],
      }),
    ]);
    expect(entries.map((entry) => `${entry.kind}:${entry.id}`)).toEqual([
      'response:c1',
      'update:u1',
    ]);
  });

  it('shows a count that says when there are more files than were counted', () => {
    expect(fileCountLabel(3, false)).toBe('3');
    expect(fileCountLabel(3, undefined)).toBe('3');
    expect(fileCountLabel(100, true)).toBe('100+');
    // Nothing counted, and older files left out: still said.
    expect(fileCountLabel(0, true)).toBe('0+');
  });
});

describe('replyDisplayText', () => {
  /** The list as `buildVisibleInitialPrompt` writes it for one file. */
  const LIST = `${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/u/a.png\` (1 bytes, image/png)\n${ATTACHED_FILES_SECTION_END}`;

  it('drops the file list only when the reply has attachments', () => {
    const files = [{ uploadId: 'u', filename: 'a.png', size: 1, contentType: 'image/png' }];
    const text = `Look${LIST}`;
    expect(replyDisplayText({ ...reply('r', 1, text), attachments: files })).toBe('Look');
    expect(replyDisplayText(reply('r', 1, text))).toBe(text.trim());
  });
  it('keeps the same heading and sentence when the person typed them and no generated list follows', () => {
    // A first message is stored as typed. These are its own words, down to the sentence.
    const files = [{ uploadId: 'u', filename: 'a.png', size: 1, contentType: 'image/png' }];
    const typed =
      'Look\n\n## Attached Files\n\nThe following files have been uploaded to the workspace:\n- a.png';
    expect(replyDisplayText({ ...reply('r', 1, typed), attachments: files })).toBe(typed);
    // Nor the whole generated shape when it names none of this message's files.
    const other = `Look${LIST.replace('/u/a.png', '/x/other.png')}`;
    expect(replyDisplayText({ ...reply('r', 1, other), attachments: files })).toBe(other.trim());
    // Nor a list followed by anything but its own closing sentence.
    const trailed = `Look${LIST}and one more thing`;
    expect(replyDisplayText({ ...reply('r', 1, trailed), attachments: files })).toBe(trailed);
  });
  it('keeps the person’s own "Attached Files" heading: only the appended section goes', () => {
    const files = [{ uploadId: 'u', filename: 'a.png', size: 1, contentType: 'image/png' }];
    const own = 'Notes\n\n## Attached Files\n\nmine';
    expect(
      replyDisplayText({
        ...reply('r', 1, `${own}${LIST}`),
        attachments: files,
      })
    ).toBe(own);
  });
  it('keeps that heading in a message stored as typed, which has no generated list', () => {
    // A first message is stored without the list; its files are in the metadata alone.
    const files = [{ uploadId: 'u', filename: 'a.png', size: 1, contentType: 'image/png' }];
    const own = 'Notes\n\n## Attached Files\n\nmine';
    expect(replyDisplayText({ ...reply('r', 1, own), attachments: files })).toBe(own);
  });
});

describe('rowReplyHint', () => {
  const now = Date.parse('2026-11-20T12:00:00Z');
  const base = {
    status: 'open',
    canReply: true,
    latestReply: {
      userId: 'me',
      name: 'Me',
      messageId: 'm',
      repliedAt: '2026-11-20T11:55:00Z',
    },
  } as unknown as InboxItem;

  it.each(['pending', 'failed'] as const)(
    'does not claim the agent responded to an undelivered %s reply',
    (deliveryState) => {
      const item = {
        ...base,
        withAgent: false,
        latestReply: { ...base.latestReply!, deliveryState },
      };
      expect(rowReplyHint(item, 'me', now)?.fresh).toBe(false);
      expect(rowReplyHint(item, 'me', now)?.text).toMatch(/not.*(delivered|confirmed)/);
      expect(agentStateLong(item)).toMatch(/not.*(delivered|confirmed)/);
    }
  );
  it('labels a newly pending reply as delivering', () => {
    const item = {
      ...base,
      withAgent: true,
      latestReply: { ...base.latestReply!, deliveryState: 'pending' as const },
    };
    expect(rowReplyHint(item, 'me', now)?.text).toContain('Delivering your reply');
  });

  it('says nothing when nobody replied', () => {
    expect(rowReplyHint({ ...base, latestReply: null }, 'me', now)).toBeNull();
  });
  it('is quiet while the reply is with the agent', () => {
    expect(rowReplyHint({ ...base, withAgent: true }, 'me', now)).toEqual({
      fresh: false,
      text: 'You replied 5m ago',
    });
  });
  it('is fresh when the agent responded and the item came back', () => {
    expect(rowReplyHint({ ...base, withAgent: false }, 'me', now)?.fresh).toBe(true);
  });
  it('is not fresh for a closed item the agent resolved', () => {
    expect(rowReplyHint({ ...base, status: 'answered', canReply: false }, 'me', now)?.fresh).toBe(
      false
    );
  });
  it('names a teammate, or a teammate without a name', () => {
    expect(replierName({ userId: 'u2', name: 'Dana' }, 'me')).toBe('Dana');
    expect(replierName({ userId: 'u2', name: null }, 'me')).toBe('A teammate');
  });
});

describe('an item with the agent is not waiting on the person', () => {
  const waiting = { agentState: 'waiting', status: 'open' } as InboxItem;
  it('is amber "paused on this" until the person replies', () => {
    expect(isPausedOnItem(waiting)).toBe(true);
    expect(agentStateShort(waiting)).toBe('paused on this');
  });
  it('drops the amber state while the reply is with the agent', () => {
    const replied = { ...waiting, withAgent: true };
    expect(isPausedOnItem(replied)).toBe(false);
    expect(agentStateShort(replied)).toBeNull();
    expect(agentStateLong(replied)).toBe('With the agent');
  });
});
