/**
 * Mock data for the Inbox v2 audits: files in agent responses, visible update notes (slice 1),
 * and an item's files in one list, the reply line and older notes on request (slice 2).
 * Layered over `setupInboxMocks` (routes registered later win): these items, their conversations
 * and the Library files their cards read.
 */
import { expect, type Locator, type Page } from '@playwright/test';

import { type InboxMockState, REPLY_ITEMS, setupInboxMocks } from './inbox-fixtures';

const NOW = Date.now();
const MIN = 60_000;
const at = (minutes: number) => NOW - minutes * MIN;

type Link = { kind: string; id: string; label: string | null };

const LONG_NAME =
  'inbox-v2-proposal-final-revised-after-review-with-the-design-team-and-the-second-round-of-comments-from-the-24-december-thread-including-every-rendering-and-the-walkthrough-notes-export-2026-12-24T14-26-00Z-do-not-rename.pdf';
const LONG_URL =
  'https://logs.example.com/a/very/long/unbroken/path/segment/that/should/never/push/the/layout/sideways/even/inside/an/update/note/or/a/file/card/label';

/** Library files by id: metadata, and the picture a preview read returns. */
export const FILES: Record<
  string,
  {
    filename: string;
    mimeType: string;
    sizeBytes: number;
    svg?: string;
    /** Real bytes for the preview read (a PDF to draw a cover from, a video to take a frame of). */
    body?: Buffer;
    status?: number;
  }
> = {
  FPDF: { filename: 'inbox-v2-proposal.pdf', mimeType: 'application/pdf', sizeBytes: 2_560_000 },
  FVIDEO: { filename: 'inbox-v2-walkthrough.mp4', mimeType: 'video/mp4', sizeBytes: 6_600_000 },
  FWIDE: {
    filename: 'desktop-item-with-files.png',
    mimeType: 'image/png',
    sizeBytes: 412_000,
    svg: picture(1280, 800, '#123a2c', 'Desktop: item with files'),
  },
  FTALL: {
    filename: 'mobile-end-of-thread.png',
    mimeType: 'image/png',
    sizeBytes: 198_000,
    svg: picture(375, 1400, '#2a2440', 'Mobile: end of thread'),
  },
  FLONG: { filename: LONG_NAME, mimeType: 'application/pdf', sizeBytes: 18_400_000 },
  FCSV: { filename: 'ops-export.csv', mimeType: 'text/csv', sizeBytes: 4_000_000 },
  FMD: { filename: 'notes.md', mimeType: 'text/markdown', sizeBytes: 3_200 },
  FRTL: {
    filename: 'تقرير-الربع-الرابع 📊 «final».pdf',
    mimeType: 'application/pdf',
    sizeBytes: 900,
  },
  FEMPTY: { filename: 'empty.bin', mimeType: 'application/octet-stream', sizeBytes: 0 },
  // The metadata read fails for a reason other than "gone": the card stays a plain link.
  FERROR: { filename: 'unreadable.pdf', mimeType: 'application/pdf', sizeBytes: 1, status: 500 },
  // The file exists, but this reader's access does not reach it.
  FDENIED: { filename: 'budget.xlsx', mimeType: 'application/pdf', sizeBytes: 1, status: 403 },
};

export function picture(width: number, height: number, fill: string, text: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="${fill}"/><rect x="24" y="24" width="${width - 48}" height="${Math.min(160, height - 48)}" rx="16" fill="#ffffff22"/><text x="48" y="110" fill="#fff" font-family="sans-serif" font-size="40">${text}</text></svg>`;
}

export const file = (id: string, label: string | null = null): Link => ({
  kind: 'file',
  id,
  label,
});

/** Files of several kinds for an item with many of them: `G00`, `G01`, … */
const GENERATED_KINDS = [
  { ext: 'png', mimeType: 'image/png', name: 'rendering' },
  { ext: 'pdf', mimeType: 'application/pdf', name: 'review-notes' },
  { ext: 'mp4', mimeType: 'video/mp4', name: 'walkthrough' },
  { ext: 'csv', mimeType: 'text/csv', name: 'export' },
  { ext: 'md', mimeType: 'text/markdown', name: 'summary' },
];
const generatedFileId = (index: number) => `G${String(index).padStart(2, '0')}`;
for (let index = 0; index < 33; index += 1) {
  const kind = GENERATED_KINDS[index % GENERATED_KINDS.length]!;
  FILES[generatedFileId(index)] = {
    filename:
      index % 7 === 3
        ? `${kind.name}-round-${index + 1}-${LONG_NAME}`
        : `${kind.name}-round-${index + 1}.${kind.ext}`,
    mimeType: kind.mimeType,
    sizeBytes: 40_000 * (index + 1) ** 2,
    ...(kind.ext === 'png' ? { svg: picture(900, 600, '#1d3b4a', `Rendering ${index + 1}`) } : {}),
  };
}

export const reply = (id: string, content: string, minutes: number) => ({
  id,
  content,
  createdAt: at(minutes),
  userId: 'user-inbox',
  attachments: [],
});
export const response = (id: string, body: string, minutes: number, links: Link[] = []) => ({
  id,
  itemId: 'q',
  author: { kind: 'agent', id: 'agent', name: 'Agent' },
  body,
  status: 'open',
  createdAt: at(minutes),
  updatedAt: at(minutes),
  replies: [],
  links,
});
const update = (id: string, minutes: number, overrides: Record<string, unknown> = {}) => ({
  id,
  createdAt: at(minutes),
  titleChanged: false,
  textChanged: false,
  addedLinks: [],
  removedLinkCount: 0,
  note: null,
  ...overrides,
});
/** An item edited 32 times: the first read brings the newest 20 notes. */
const OLDER_UPDATES_CURSOR = 'older-update-notes';
const OLDER_UPDATE_NOTES = 12;
const MANY_UPDATE_NOTES = Array.from({ length: 32 }, (_, index) =>
  update(`u-${String(index).padStart(2, '0')}`, 120 - index * 3, {
    titleChanged: index % 3 === 0,
    textChanged: index % 2 === 0,
    addedLinks: index === 31 ? [file('FPDF', 'Latest proposal')] : [],
    note: index % 5 === 0 ? `Edit ${index + 1}: tightened the wording.` : null,
  })
);

export const conversation = (overrides: Record<string, unknown>) => ({
  replies: [],
  responses: [],
  updates: [],
  nextUpdateCursor: null,
  nextReplyCursor: null,
  nextResponseCursor: null,
  hasMore: false,
  ...overrides,
});

export const item = (overrides: Record<string, unknown> & { ref: string }) => ({
  ...REPLY_ITEMS[0]!,
  kind: 'review',
  projectId: 'p-billing',
  projectName: 'Acme Billing',
  topic: 'Inbox review',
  blocking: false,
  answerSpec: { type: 'options', options: ['Looks good', 'Needs changes'], allowText: false },
  latestReply: undefined,
  withAgent: false,
  links: [],
  createdAt: new Date(at(180)).toISOString(),
  // One row each in the list: these items are not a stack.
  stackKey: `stack-${overrides.ref}`,
  ...overrides,
});

/** The thread of 24 December: the person asks for the files, the agent edits, then responds. */
export const DEC24 = item({
  ref: 'ask:dec24',
  title: 'Review the Inbox v2 proposal',
  body: 'The proposal is ready: a walkthrough, the renderings and the five slices I suggest.',
  links: [
    file('FPDF', 'Proposal (PDF)'),
    file('FVIDEO', 'Walkthrough'),
    { kind: 'idea', id: 'idea-1', label: 'Inbox conversation idea' },
  ],
  latestReply: {
    userId: 'user-inbox',
    name: 'Inbox Tester',
    messageId: 'r-1',
    repliedAt: new Date(at(40)).toISOString(),
  },
});

/** Every awkward thing a card, a chip row and a note must survive. */
export const STRESS = item({
  ref: 'ask:stress',
  title:
    'A review whose attachments have very long names, missing files, unreadable files, pictures of every shape and more links than fit on one row of chips',
  body: 'Everything below is a stress case.',
  links: [
    file('FLONG', null),
    file('FCSV', LONG_NAME.replace('.pdf', '')),
    file('FGONE', 'A report that was deleted from the Library last week'),
    file('FERROR', 'Unreadable'),
    file('FDENIED', 'A budget only the owners can open'),
    file('FRTL', null),
    file('FEMPTY', null),
    file('FMD', 'Notes'),
    ...Array.from({ length: 8 }, (_, index) => ({
      kind: index % 2 ? 'pr' : 'idea',
      id: index % 2 ? `https://github.com/acme/repo/pull/${index + 100}` : `idea-${index}`,
      label: `Reference ${index + 1} with a fairly long label`,
    })),
  ],
});

export const MANY_UPDATES = item({
  ref: 'ask:many-updates',
  title: 'An item the agent keeps editing',
  body: 'It has been edited more times than one read returns.',
  links: [file('FPDF', 'Latest proposal')],
});

/** More files than fit on a screen, of every kind, and more than the read lists. */
export const MANY_FILES = item({
  ref: 'ask:many-files',
  title: 'Everything from the design review, in one place',
  body: 'Renderings, exports and notes from every round.',
  links: [
    file('FLONG', null),
    file('FGONE', 'A report that was deleted from the Library last week'),
    file('FDENIED', 'A budget only the owners can open'),
    file('FRTL', null),
  ],
  filesTruncated: true,
  latestReply: {
    userId: 'user-inbox',
    name: 'Inbox Tester',
    messageId: 'r-1',
    repliedAt: new Date(at(200)).toISOString(),
  },
});

/** The reader replied and the agent has not answered: the item is with the agent. */
export const WITH_AGENT = item({
  ref: 'ask:with-agent',
  title: 'Which export format should the report use?',
  body: 'CSV is smaller; the spreadsheet keeps the formatting.',
  links: [file('FCSV', 'Sample export')],
  latestReply: {
    userId: 'user-inbox',
    name: 'Inbox Tester',
    messageId: 'r-1',
    repliedAt: new Date(at(4)).toISOString(),
    deliveryState: null,
  },
  withAgent: true,
});

/** The reader's reply may not have reached the agent: the closing line is a warning. */
export const UNDELIVERED = item({
  ref: 'ask:undelivered',
  title: 'Should the export include archived rows?',
  body: 'Including them doubles the file size.',
  latestReply: {
    userId: 'user-inbox',
    name: 'Inbox Tester',
    messageId: 'r-1',
    repliedAt: new Date(at(6)).toISOString(),
    deliveryState: 'failed',
  },
  withAgent: true,
});

/** Nothing attached anywhere: no paperclip and no file count on its row. */
export const NO_FILES = item({
  ref: 'ask:no-files',
  title: 'A question with nothing attached',
  body: 'Should the weekly summary go out on Monday or Friday?',
});

/** Pictures in the ask, above the turn the item opens at: they load late and push it down. */
export const LATE_PICTURES = item({
  ref: 'ask:late-pictures',
  title: 'Two renderings to compare',
  body: 'Both renderings are attached.',
  links: [file('FWIDE', 'Desktop rendering'), file('FTALL', 'Phone rendering')],
  latestReply: {
    userId: 'user-inbox',
    name: 'Inbox Tester',
    messageId: 'r-1',
    repliedAt: new Date(at(40)).toISOString(),
  },
});

export const FILE_CONVERSATIONS: Record<string, Record<string, unknown>> = {
  'ask:late-pictures': conversation({
    replies: [reply('r-1', 'Which one do you recommend?', 40)],
    responses: [
      // One short turn: what follows the opening turn is shorter than the screen, so the item
      // opens at the scroller's end and late pictures above would leave the turn mid-screen.
      response('c-1', 'The phone rendering: it keeps the files next to the words.', 20),
    ],
  }),
  'ask:dec24': conversation({
    replies: [reply('r-1', 'Can you send me the PDF and the pictures here?', 40)],
    responses: [
      response('c-0', 'I filed this from the review task.', 170),
      response(
        'c-1',
        'Here they are. The **PDF** is the full proposal; the two pictures show the item with its files on desktop and the end of the thread on a phone.',
        20,
        [
          file('FWIDE', 'Desktop item'),
          file('FTALL', 'End of the thread'),
          { kind: 'pr', id: 'https://github.com/acme/repo/pull/3256', label: 'Slice 1' },
        ]
      ),
    ],
    updates: [
      update('u-1', 30, {
        textChanged: true,
        addedLinks: [file('FPDF', 'Proposal (PDF)'), file('FVIDEO', 'Walkthrough')],
        note: 'Added the PDF and the walkthrough you asked for.',
      }),
    ],
  }),
  'ask:stress': conversation({
    replies: [reply('r-1', 'Send everything.', 60)],
    responses: [
      response('c-1', 'All of it, including the ones that no longer exist.', 50, [
        file('FLONG', null),
        file('FGONE', null),
        file('FTALL', null),
        file('FWIDE', LONG_NAME.replace('.pdf', '')),
        { kind: 'pr', id: 'https://github.com/acme/repo/pull/1', label: LONG_NAME },
      ]),
    ],
    updates: [
      update('u-1', 45, {
        titleChanged: true,
        textChanged: true,
        removedLinkCount: 3,
        addedLinks: [
          file('FLONG', null),
          file('FERROR', 'Unreadable'),
          { kind: 'pr', id: 'https://github.com/acme/repo/pull/2', label: 'A pull request' },
        ],
        note: `See ${LONG_URL} and the rest of this deliberately long note, which goes on for as long as the setting allows so that wrapping is exercised properly on a phone.`,
      }),
      update('u-2', 30),
    ],
  }),
  // The newest notes come with the item; the older ones are a second page.
  'ask:many-updates': conversation({
    updates: MANY_UPDATE_NOTES.slice(OLDER_UPDATE_NOTES),
    nextUpdateCursor: OLDER_UPDATES_CURSOR,
    hasMore: true,
  }),
  'ask:many-files': conversation({
    replies: [reply('r-1', 'Send me every rendering, please.', 200)],
    responses: Array.from({ length: 11 }, (_, round) =>
      response(
        `c-${String(round).padStart(2, '0')}`,
        `Round ${round + 1}: three more files from the review.`,
        190 - round * 15,
        [0, 1, 2].map((slot) => file(generatedFileId(round * 3 + slot), null))
      )
    ),
  }),
  'ask:undelivered': conversation({
    replies: [reply('r-1', 'Yes, include them.', 6)],
  }),
  'ask:no-files': conversation({
    responses: [response('c-0', 'Either works for the team; Monday is the current habit.', 30)],
  }),
  'ask:with-agent': conversation({
    replies: [reply('r-1', 'The spreadsheet. Can you also add the totals row?', 4)],
    responses: [response('c-0', 'Both samples are attached to the request.', 30)],
  }),
};

/** Later pages of a conversation, by the cursor that asks for them. */
export const FILE_CONVERSATION_PAGES: Record<string, Record<string, unknown>> = {
  [OLDER_UPDATES_CURSOR]: conversation({ updates: MANY_UPDATE_NOTES.slice(0, OLDER_UPDATE_NOTES) }),
};

type MockFile = { link: Link; addedAt: number | null; source: Record<string, string> };
type Thread = {
  responses?: { id: string; createdAt: number; links: Link[] }[];
  updates?: { id: string; createdAt: number; addedLinks: Link[] }[];
};

/**
 * The files of an item as the server lists them: the ask's files (dated by the edit that added
 * them when there is one) and every response's, one row per file, newest first.
 */
export function filesOf(found: { links?: Link[]; createdAt: string }, thread: Thread): MockFile[] {
  const byId = new Map<string, MockFile>();
  const put = (next: MockFile) => {
    if (next.link.kind !== 'file' && next.link.kind !== 'library') return;
    const seen = byId.get(next.link.id);
    if (!seen || (next.addedAt ?? 0) > (seen.addedAt ?? 0)) byId.set(next.link.id, next);
  };
  for (const link of found.links ?? []) {
    const note = [...(thread.updates ?? [])]
      .sort((a, b) => b.createdAt - a.createdAt)
      .find((candidate) => candidate.addedLinks.some((added) => added.id === link.id));
    put(
      note
        ? { link, addedAt: note.createdAt, source: { kind: 'update', noteId: note.id } }
        : { link, addedAt: Date.parse(found.createdAt), source: { kind: 'ask' } }
    );
  }
  for (const turn of thread.responses ?? [])
    for (const link of turn.links)
      put({ link, addedAt: turn.createdAt, source: { kind: 'response', threadId: turn.id } });
  return [...byId.values()].sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0));
}

/** Every page of an item's conversation, as one thread (the list row counts all of it). */
function wholeThread(ref: string): Thread {
  const first = (FILE_CONVERSATIONS[ref] ?? {}) as Thread;
  const older =
    ref === 'ask:many-updates' ? (FILE_CONVERSATION_PAGES[OLDER_UPDATES_CURSOR] as Thread) : {};
  return {
    responses: [...(first.responses ?? []), ...(older.responses ?? [])],
    updates: [...(first.updates ?? []), ...(older.updates ?? [])],
  };
}

/** Each item with the file count its list row carries. */
export const FILE_ITEMS = [
  DEC24,
  STRESS,
  MANY_UPDATES,
  LATE_PICTURES,
  MANY_FILES,
  WITH_AGENT,
  UNDELIVERED,
  NO_FILES,
].map((found) => ({
  ...found,
  fileCount: filesOf(found as { links?: Link[]; createdAt: string }, wholeThread(found.ref)).length,
}));

/** `more` further items with nothing attached, so a walk through the inbox has two-digit places. */
export function fileState(more = 0): InboxMockState {
  const filler = Array.from({ length: more }, (_, index) =>
    item({
      ref: `ask:filler-${index}`,
      title: `Another question, number ${index + 1}`,
      body: 'Nothing attached.',
      fileCount: 0,
    })
  );
  return {
    // Ahead of the others, so the items with files come late in the walk.
    items: [...filler, ...FILE_ITEMS] as InboxMockState['items'],
    answered: [],
    archived: [],
    replied: [],
  };
}

/**
 * The inbox mocks, plus these items' conversations and the Library reads their cards make.
 * `libraryDelayMs` holds every Library read back, as a slow connection would.
 */
export async function setupInboxFileMocks(
  page: Page,
  state: InboxMockState,
  { libraryDelayMs = 0 }: { libraryDelayMs?: number } = {}
) {
  await setupInboxMocks(page, state);
  await page.route('**/api/projects/*/inbox/items/*', (route) => {
    const ref = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop()!);
    const found = state.items.find((candidate) => candidate.ref === ref);
    const thread = FILE_CONVERSATIONS[ref];
    if (route.request().method() !== 'GET' || !found) return route.fallback();
    if (!thread && !ref.startsWith('ask:filler-')) return route.fallback();
    const cursor = new URL(route.request().url()).searchParams.get('updateCursor');
    // A later page: more of the conversation, and no list of files (that comes once).
    if (cursor)
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          item: found,
          conversation: FILE_CONVERSATION_PAGES[cursor] ?? null,
          context: null,
        }),
      });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        // The count and whether older files were left out are on the item, as on a list row.
        item: found,
        conversation: thread ?? conversation({}),
        context: { before: [], since: { messages: [], activityCount: 0, truncated: false } },
        files: filesOf(found as { links?: Link[]; createdAt: string }, wholeThread(ref)),
      }),
    });
  });
  await page.route('**/api/projects/*/library/**', async (route) => {
    if (libraryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, libraryDelayMs));
    const [, id, preview] =
      /\/library\/([^/]+)(\/preview)?$/.exec(new URL(route.request().url()).pathname) ?? [];
    const found = id ? FILES[id] : undefined;
    if (!found)
      return route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'NOT_FOUND', message: 'File not found' }),
      });
    if (found.status)
      return route.fulfill({
        status: found.status,
        contentType: 'application/json',
        body: JSON.stringify(
          found.status === 403
            ? { error: 'FORBIDDEN', message: 'Not allowed' }
            : { error: 'INTERNAL', message: 'Could not read the file' }
        ),
      });
    if (preview)
      return route.fulfill({
        status: 200,
        contentType: found.svg ? 'image/svg+xml' : found.mimeType,
        body: found.body ?? found.svg ?? '',
      });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        file: {
          id,
          projectId: 'p-billing',
          directory: '/prototypes/inbox-v2/',
          description: null,
          uploadedBy: 'user-inbox',
          uploadSource: 'agent',
          uploadSessionId: null,
          uploadTaskId: null,
          replacedAt: null,
          replacedBy: null,
          status: 'ready',
          extractedTextPreview: null,
          createdAt: new Date(at(60)).toISOString(),
          updatedAt: new Date(at(60)).toISOString(),
          filename: found.filename,
          mimeType: found.mimeType,
          sizeBytes: found.sizeBytes,
        },
        tags: [],
      }),
    });
  });
}

/**
 * The item is open at `turn`: its top is at the top of the item's scroller, or the scroller is
 * at its end because what follows the turn is shorter than the screen (the turn then starts
 * lower down, never above the top). Measured, because "in the viewport" is also true of a turn
 * that has drifted halfway down.
 */
export async function expectOpenedAt(page: Page, turn: Locator) {
  await expect
    .poll(async () => {
      const scroller = page.getByTestId('inbox-item-scroll');
      const [top, turnTop, atEnd] = await Promise.all([
        scroller.evaluate((element) => element.getBoundingClientRect().top),
        // The "New since your reply" line comes into view with the turn it sits above.
        turn.evaluate((element) => {
          const before = element.previousElementSibling;
          return (before?.hasAttribute('data-new-since') ? before : element).getBoundingClientRect()
            .top;
        }),
        scroller.evaluate(
          (element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 2
        ),
      ]);
      return atEnd ? turnTop >= top - 24 : Math.abs(turnTop - top) <= 24;
    })
    .toBe(true);
}
