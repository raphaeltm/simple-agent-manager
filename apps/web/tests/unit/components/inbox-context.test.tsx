/**
 * An inbox item's Context, opened: the chat messages around the ask are drawn by the chat's own
 * renderer. Every case opens the real disclosure (the body is loaded on demand) with context
 * messages in the shape the item read returns them, so the mapper, the converter and the
 * renderer are all in the path.
 */
import {
  ATTACHED_FILES_SECTION_END,
  ATTACHED_FILES_SECTION_START,
  buildSamNotice,
  type InboxContextMessage,
  type InboxItemContext,
  SAM_NOTICE_METADATA_KEY,
} from '@simple-agent-manager/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetStillTurnsForTests } from '../../../src/components/file-card/still-queue';
import { installIntersectionObserver } from '../../helpers/intersection-observer';

vi.mock('../../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getTtsApiUrl: () => 'https://api.example.test/tts',
}));
vi.mock('../../../src/contexts/GlobalAudioContext', () => ({
  useGlobalAudio: () => ({ startPlayback: vi.fn() }),
}));
vi.mock('../../../src/hooks/useQueryScope', () => ({ useQueryScope: () => 'user-1' }));

// Imported after the mocks so the mocked modules are in place.
const { InboxContextDisclosure } =
  await import('../../../src/components/inbox/InboxContextDisclosure');
const { contextTurns } = await import('../../../src/components/inbox/inbox-context-items');
const { withoutCutOffAttachedFilesList } =
  await import('../../../src/components/sent-attachments/attached-files-text');

let at = 1_759_000_000_000;
function message(over: Partial<InboxContextMessage> & { id: string }): InboxContextMessage {
  at += 1_000;
  const base = { role: 'assistant', content: over.id, createdAt: at, truncated: false };
  // The app's read states what was stored beside every user-role message, null when nothing.
  return over.role === 'user' ? { ...base, toolMetadata: null, ...over } : { ...base, ...over };
}

function contextOf(
  before: InboxContextMessage[],
  since: Partial<InboxItemContext['since']> = {}
): InboxItemContext {
  return { before, since: { messages: [], activityCount: 0, truncated: false, ...since } };
}

async function openContext(context: InboxItemContext) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <InboxContextDisclosure context={context} projectId="p1" sessionId="sess-1" />
      </MemoryRouter>
    </QueryClientProvider>
  );
  // Folded: nothing of the chat is on the page yet.
  expect(screen.queryByTestId('inbox-context-messages')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /^Context/ }));
  // The body is its own chunk; the first open in a run also pays for loading the chat renderer.
  return within(await screen.findByTestId('inbox-context-messages', {}, { timeout: 15_000 }));
}

const turns = () => screen.getAllByTestId('inbox-context-turn');

beforeEach(() => {
  resetStillTurnsForTests();
  installIntersectionObserver();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 200 }))
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("an inbox item's Context, opened", () => {
  it('draws an agent reply as markdown, the way the chat does', { timeout: 20_000 }, async () => {
    const reply = [
      'I compared **both** charts:',
      '',
      '- the first keeps the grid',
      '- the second keeps the legend',
      '',
      '| Chart | Error |',
      '| --- | --- |',
      '| First | 4.1 |',
      '',
      '```ts',
      'const best = pick(charts);',
      '```',
    ].join('\n');

    const body = await openContext(contextOf([message({ id: 'a1', content: reply })]));

    expect(body.getByText('both').tagName).toBe('STRONG');
    expect(body.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'the first keeps the grid',
      'the second keeps the legend',
    ]);
    expect(body.getByRole('table')).toBeVisible();
    // A highlighted block: the code is split into tokens, so read the block's text.
    expect(document.querySelector('pre')?.textContent).toContain('const best = pick(charts);');
    expect(document.body.textContent).not.toContain('```');
    // None of the markdown source is left on the page.
    expect(document.body.textContent).not.toContain('**both**');
    expect(document.body.textContent).not.toContain('| --- |');
    expect(turns()[0]).toHaveAttribute('data-kind', 'agent_message');
    expect(document.querySelector('.glass-msg-agent')).not.toBeNull();
  });

  it("draws the person's message as their bubble", async () => {
    await openContext(
      contextOf([message({ id: 'u1', role: 'user', content: 'Use the second chart.' })])
    );

    const bubble = document.querySelector<HTMLElement>('.glass-msg-user');
    expect(bubble?.textContent).toContain('Use the second chart.');
  });

  it('names who is speaking for a screen reader, where the row does not say so', async () => {
    const notice = buildSamNotice({
      type: 'inbox.answer',
      headline: 'Your question was answered',
      severity: 'info',
      refs: [],
    });
    await openContext(
      contextOf([
        message({ id: 'u1', role: 'user', content: 'Use the second chart.' }),
        message({ id: 'a1', content: 'Done.' }),
        message({
          id: 'n1',
          role: 'user',
          content: 'Delivered by SAM',
          toolMetadata: { kind: 'durable_prompt_delivery', [SAM_NOTICE_METADATA_KEY]: notice },
        }),
        message({ id: 's1', role: 'user', origin: 'system', content: 'Injected by SAM' }),
        message({
          id: 't1',
          role: 'user',
          content: 'From a teammate',
          toolMetadata: {
            kind: 'durable_prompt_delivery',
            source: 'user_followup',
            onBehalfOfUserId: 'user-2',
            senderName: 'Noor Haddad',
          },
        }),
      ])
    );

    const spoken = turns().map((turn) => turn.querySelector('.sr-only')?.textContent ?? null);
    expect(spoken.slice(0, 2)).toEqual(['Message to the agent:', 'Agent:']);
    // A notice and a folded prompt name themselves; a teammate's message carries their name.
    expect(turns()[2]?.textContent).not.toMatch(/Message to the agent:|Agent:/);
    expect(turns()[3]?.textContent).not.toMatch(/Message to the agent:|Agent:/);
    expect(turns()[4]?.textContent).not.toMatch(/Message to the agent:|Agent:/);
    expect(within(turns()[4]!).getByTestId('user-message-attribution')).toHaveTextContent(
      'Noor Haddad · shared access'
    );
  });

  it('leaves a message’s own actions to the chat', async () => {
    const body = await openContext(
      contextOf([
        message({ id: 'u1', role: 'user', content: 'Use the second chart.' }),
        message({ id: 'a1', content: 'Done.' }),
      ])
    );

    // Both messages are drawn; neither carries the chat's details, copy or read-aloud buttons.
    expect(turns()).toHaveLength(2);
    expect(body.queryByRole('button', { name: 'Message info' })).not.toBeInTheDocument();
    expect(body.queryByRole('button', { name: 'Copy message' })).not.toBeInTheDocument();
    expect(body.queryByRole('button', { name: /read aloud|listen|play/i })).not.toBeInTheDocument();
    expect(body.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Hide context',
    ]);
  });

  it('shows which inbox item a reply was about, as the chat does', async () => {
    const body = await openContext(
      contextOf([
        message({
          id: 'u1',
          role: 'user',
          content: 'Yes, include VAT.',
          toolMetadata: {
            kind: 'durable_prompt_delivery',
            source: 'inbox_reply',
            inboxRef: 'ask:01ASK',
            inboxTitle: 'Should EU prices include VAT?',
          },
        }),
      ])
    );

    expect(
      body.getByRole('link', { name: 'Open the inbox item: Should EU prices include VAT?' })
    ).toHaveTextContent('Re: Should EU prices include VAT?');
    expect(document.querySelector('.glass-msg-user')?.textContent).toContain('Yes, include VAT.');
  });

  it('never draws a message as a bubble when what the chat stored beside it was left out', async () => {
    const body = await openContext(
      contextOf([
        message({
          id: 'n1',
          role: 'user',
          content: 'Human response to ask 01ASK: Yes',
          toolMetadata: null,
          toolMetadataOmitted: true,
        }),
        // Control: a message with nothing stored beside it is still the person's bubble.
        message({ id: 'u1', role: 'user', content: 'Typed by me', toolMetadata: null }),
      ])
    );

    expect(turns()[0]).toHaveAttribute('data-kind', 'not-shown');
    expect(turns()[0]).toHaveTextContent('This message can’t be shown here. Read it in the chat');
    expect(within(turns()[0]!).getByRole('link', { name: 'Read it in the chat' })).toHaveAttribute(
      'href',
      '/projects/p1/chat/sess-1'
    );
    expect(body.queryByText(/Human response to ask/)).not.toBeInTheDocument();
    const bubbles = [...document.querySelectorAll<HTMLElement>('.glass-msg-user')];
    expect(bubbles.map((bubble) => bubble.textContent)).toEqual([
      expect.stringContaining('Typed by me'),
    ]);
  });

  it('never draws a message as the reader’s own when the API did not say what was stored beside it', async () => {
    // An API older than this app answers without `origin`, `toolMetadata` or the left-out mark.
    const legacy = (id: string, role: string, content: string): InboxContextMessage => ({
      id,
      role,
      content,
      createdAt: Date.now(),
      truncated: false,
    });
    const body = await openContext(
      contextOf([
        legacy('n1', 'user', 'Human response to ask 01ASK: Yes'),
        // Control: an agent's reply needs no record to be told whose it is.
        legacy('a1', 'assistant', 'Agent reply'),
        // Control: the same words with the record stated are the person's bubble.
        message({ id: 'u1', role: 'user', content: 'Typed by me', toolMetadata: null }),
      ])
    );

    expect(turns().map((turn) => turn.getAttribute('data-kind'))).toEqual([
      'not-shown',
      'agent_message',
      'user_message',
    ]);
    expect(body.queryByText(/Human response to ask/)).not.toBeInTheDocument();
    expect(body.getByText('Agent reply')).toBeVisible();
    const bubbles = [...document.querySelectorAll<HTMLElement>('.glass-msg-user')];
    expect(bubbles.map((bubble) => bubble.textContent)).toEqual([
      expect.stringContaining('Typed by me'),
    ]);
  });

  it('leaves a picture named by address a link, and never requests it', async () => {
    const body = await openContext(
      contextOf([
        message({
          id: 'a1',
          content: 'The chart: ![Rates by region](https://images.example.com/rates.png)',
        }),
        message({
          id: 'u1',
          role: 'user',
          content: 'Mine: ![](https://images.example.com/mine.png)',
        }),
      ])
    );

    expect(document.querySelector('[data-testid="inbox-context-messages"] img')).toBeNull();
    expect(body.getByRole('link', { name: 'Rates by region' })).toHaveAttribute(
      'href',
      'https://images.example.com/rates.png'
    );
    // No caption: the address stands in for it.
    expect(body.getByRole('link', { name: 'https://images.example.com/mine.png' })).toHaveAttribute(
      'href',
      'https://images.example.com/mine.png'
    );
  });

  it('shows the files sent with a message as cards, not the list of workspace paths', async () => {
    const text = `Compare these${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/U-PIC/chart.png\` (40000 bytes, image/png)\n${ATTACHED_FILES_SECTION_END}`;

    const body = await openContext(
      contextOf([
        message({
          id: 'u1',
          role: 'user',
          content: text,
          toolMetadata: {
            attachments: [
              { uploadId: 'U-PIC', filename: 'chart.png', size: 40_000, contentType: 'image/png' },
            ],
          },
        }),
      ])
    );

    const cards = within(body.getByRole('list', { name: 'Files sent with this message' }));
    expect(cards.getByRole('button', { name: /^Open chart\.png, PNG/ })).toBeVisible();
    expect(document.querySelector('.glass-msg-user')?.textContent).toContain('Compare these');
    expect(document.body.textContent).not.toContain('/workspaces/.private');
  });

  it('never draws a message SAM delivered as the reader’s own bubble', async () => {
    const notice = buildSamNotice({
      type: 'inbox.answer',
      headline: 'Your question was answered',
      severity: 'info',
      refs: [],
    });
    const delivered = 'Human response to ask 01MAP2HKFQS7JTTZG5WHFWB95G in session 1baf75a6: Yes';

    const body = await openContext(
      contextOf([
        message({
          id: 'n1',
          role: 'user',
          content: delivered,
          toolMetadata: { kind: 'durable_prompt_delivery', [SAM_NOTICE_METADATA_KEY]: notice },
        }),
        // Control: the same text typed by the person is their bubble.
        message({ id: 'u1', role: 'user', content: 'Typed by me' }),
      ])
    );

    expect(body.getByText('Your question was answered')).toBeVisible();
    const bubbles = [...document.querySelectorAll<HTMLElement>('.glass-msg-user')];
    expect(bubbles.map((bubble) => bubble.textContent)).toEqual([
      expect.stringContaining('Typed by me'),
    ]);
  });

  it('keeps a prompt SAM injected folded', async () => {
    const body = await openContext(
      contextOf([
        message({
          id: 's1',
          role: 'user',
          origin: 'system',
          content: 'Reminder from SAM: call get_instructions first.',
        }),
        message({ id: 'u1', role: 'user', content: 'Typed by me' }),
      ])
    );

    const folded = body.getByText('Show system context').closest('details');
    expect(folded).not.toBeNull();
    expect(folded).not.toHaveAttribute('open');
    expect(document.querySelectorAll('.glass-msg-user')).toHaveLength(1);
  });

  it('keeps two replies apart when only tool runs sat between them', async () => {
    await openContext(
      contextOf([
        message({ id: 'a1', content: 'First reply.' }),
        message({ id: 'a2', content: 'Second reply.' }),
      ])
    );

    expect(turns().map((turn) => turn.textContent)).toEqual([
      expect.stringContaining('First reply.'),
      expect.stringContaining('Second reply.'),
    ]);
    expect(turns()[0]?.textContent).not.toContain('Second reply.');
  });

  it('never shows part of the list of workspace paths when a long message was cut inside it', async () => {
    const attachments = [
      { uploadId: 'U-PIC', filename: 'chart.png', size: 40_000, contentType: 'image/png' },
      { uploadId: 'U-TWO', filename: 'rates.csv', size: 900, contentType: 'text/csv' },
    ];
    const whole = `Compare these${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/U-PIC/chart.png\` (40000 bytes, image/png)\n- \`/workspaces/.private/U-TWO/rates.csv\` (900 bytes, text/csv)\n${ATTACHED_FILES_SECTION_END}`;
    // Every place the server's cut can land inside the generated list.
    const cuts = [
      // Inside the heading, from its title on.
      whole.indexOf('## Attached Files') + '## Attached Files'.length,
      whole.indexOf('The following files') + 12,
      whole.indexOf('- `/workspaces') + 5,
      whole.indexOf('chart.png` (') + 14,
      whole.indexOf('- `/workspaces/.private/U-TWO'),
      whole.indexOf('rates.csv') + 3,
      whole.indexOf('These are absolute') + 9,
    ];
    const body = await openContext(
      contextOf([
        ...cuts.map((cut, index) =>
          message({
            id: `u${index}`,
            role: 'user',
            content: whole.slice(0, cut),
            truncated: true,
            toolMetadata: { attachments },
          })
        ),
        // Control: a long message cut in the person's own words keeps its cut mark and note.
        message({
          id: 'own',
          role: 'user',
          content: 'My own long text',
          truncated: true,
          toolMetadata: { attachments },
        }),
      ])
    );

    expect(document.body.textContent).not.toContain('/workspaces');
    expect(document.body.textContent).not.toContain('Attached Files');
    const bubbles = [...document.querySelectorAll<HTMLElement>('.glass-msg-user')];
    expect(bubbles.map((bubble) => bubble.textContent?.trim())).toEqual([
      // No path can be read yet in the first three, so whose list it is cannot be told: what
      // is left of it goes, and the message still says it was cut.
      'Compare these…',
      'Compare these…',
      'Compare these…',
      // From the first whole path on, the list names this message's own files: nothing of the
      // person's is missing.
      'Compare these',
      'Compare these',
      'Compare these',
      'Compare these',
      'My own long text…',
    ]);
    expect(body.getAllByRole('list', { name: 'Files sent with this message' })).toHaveLength(8);
    const cutTurns = turns()
      .map((turn, index) => (within(turn).queryByTestId('inbox-context-cut') ? index : -1))
      .filter((index) => index >= 0);
    expect(cutTurns).toEqual([0, 1, 2, 7]);
  });

  it('keeps a pasted list of other files, and still says the message was cut', async () => {
    // The person pasted an earlier message's list into a long one and sent a different file;
    // the server's cut landed inside the paste.
    const pasted = `Last time you got these:${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/U-OLD/report.csv\` (10 bytes, text/csv)\n- \`/workspaces/.private/U-OL`;
    const body = await openContext(
      contextOf([
        message({
          id: 'u1',
          role: 'user',
          content: pasted,
          truncated: true,
          toolMetadata: {
            attachments: [
              { uploadId: 'U-NEW', filename: 'chart.png', size: 40_000, contentType: 'image/png' },
            ],
          },
        }),
      ])
    );

    const bubble = document.querySelector<HTMLElement>('.glass-msg-user');
    expect(bubble?.textContent).toContain('Last time you got these:');
    expect(bubble?.textContent).toContain('/workspaces/.private/U-OLD/report.csv');
    expect(body.getByTestId('inbox-context-cut')).toBeVisible();
  });

  it('says when only part of a message is shown, and links to the chat', async () => {
    const body = await openContext(
      contextOf([
        message({ id: 'a1', content: 'A long reply that was cut', truncated: true }),
        message({ id: 'a2', content: 'A whole reply' }),
      ])
    );

    const notes = body.getAllByTestId('inbox-context-cut');
    expect(notes).toHaveLength(1);
    expect(turns()[0]).toContainElement(notes[0]!);
    expect(within(notes[0]!).getByRole('link', { name: 'Read it in the chat' })).toHaveAttribute(
      'href',
      '/projects/p1/chat/sess-1'
    );
    expect(turns()[0]?.textContent).toContain('A long reply that was cut…');
  });

  it('shows what the agent did since as messages and one count of tool runs', async () => {
    const body = await openContext(
      contextOf([message({ id: 'u1', role: 'user', content: 'Go ahead.' })], {
        messages: [message({ id: 'a1', content: 'Started on the *migration*.' })],
        activityCount: 41,
        truncated: true,
      })
    );

    expect(body.getByText('migration').tagName).toBe('EM');
    expect(body.getByRole('heading', { level: 3, name: 'Since it asked' })).toBeVisible();
    expect(body.getByTestId('inbox-context-tool-runs')).toHaveTextContent(
      /^At least 41 tool runs$/
    );
    // The folded line says the count is a floor too.
    expect(screen.getByRole('button', { name: /^Context/ })).toHaveTextContent(
      '1 message before · 42+ things done since'
    );
    const more = body.getByTestId('inbox-context-more');
    expect(more).toHaveTextContent('More happened since it asked. Read it in the chat');
    expect(within(more).getByRole('link', { name: 'Read it in the chat' })).toHaveAttribute(
      'href',
      '/projects/p1/chat/sess-1'
    );
    expect(body.queryByText('Nothing yet.')).not.toBeInTheDocument();
  });

  it('counts tool runs exactly when everything since was read', async () => {
    const body = await openContext(
      contextOf([message({ id: 'a1', content: 'Asked.' })], { activityCount: 1 })
    );

    expect(body.getByTestId('inbox-context-tool-runs')).toHaveTextContent(/^1 tool run$/);
    expect(body.queryByTestId('inbox-context-more')).not.toBeInTheDocument();
  });

  it('says more happened when the read stopped early with nothing to count', async () => {
    const body = await openContext(
      contextOf([message({ id: 'a1', content: 'Asked.' })], { truncated: true })
    );

    expect(body.getByTestId('inbox-context-more')).toBeVisible();
    expect(body.queryByText('Nothing yet.')).not.toBeInTheDocument();
    expect(body.queryByTestId('inbox-context-tool-runs')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Context/ })).toHaveTextContent(
      '1 message before · more done since'
    );
  });

  it('folds again from its end, and puts focus back on the button that opens it', async () => {
    const body = await openContext(contextOf([message({ id: 'a1', content: 'Asked.' })]));

    fireEvent.click(body.getByRole('button', { name: 'Hide context' }));

    expect(screen.queryByTestId('inbox-context-messages')).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: /^Context/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveFocus();
  });

  it('says so when nothing happened since', async () => {
    const body = await openContext(contextOf([message({ id: 'a1', content: 'Asked.' })]));

    expect(body.getByText('Nothing yet.')).toBeVisible();
    expect(body.queryByTestId('inbox-context-tool-runs')).not.toBeInTheDocument();
    // The message before the ask is there, so the empty line is not an empty page.
    expect(turns()).toHaveLength(1);
  });

  it('draws many messages, each one turn', async () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      message({
        id: `m${index}`,
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `Message ${index}`,
      })
    );

    await openContext(contextOf(many));

    expect(turns()).toHaveLength(40);
    expect(document.querySelectorAll('.glass-msg-user')).toHaveLength(20);
  });
});

describe('withoutCutOffAttachedFilesList', () => {
  const files = [{ uploadId: 'U-PIC', filename: 'chart.png' }];
  const line = '- `/workspaces/.private/U-PIC/chart.png` (40000 bytes, image/png)';
  const kept = (content: string) => ({ text: content, complete: false });

  it.each([
    ['a heading of their own', 'Notes\n\n## Attached Fil'],
    [
      'the heading with other words after it',
      'Notes\n\n## Attached Files\n\nThe following are mine',
    ],
    [
      'their own list under the generated heading',
      `Notes${ATTACHED_FILES_SECTION_START}- my own point`,
    ],
    [
      'a path line with words of their own after it',
      `Notes${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/U-PIC/chart.png\` is the one I mean`,
    ],
    [
      'their own words after a whole generated line',
      `Notes${ATTACHED_FILES_SECTION_START}${line}\nAnd one more thing`,
    ],
    [
      'a whole line for a file that was not sent with this message',
      `Notes${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/U-OLD/report.csv\` (10 bytes, text/csv)\n- \`/workspaces/.priv`,
    ],
    [
      'part of a line whose path is not a file sent with this message',
      `Notes${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/U-OLD/rep`,
    ],
    [
      'a line for the same name under another upload',
      `Notes${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/U-OLD/chart.png\` (4`,
    ],
  ])('keeps %s', (_name, content) => {
    expect(withoutCutOffAttachedFilesList(content, files)).toEqual(kept(content));
  });

  it.each([
    ['the whole path of a file sent', `${line.slice(0, line.indexOf(' ('))}`, true],
    ['a whole line and the start of the next', `${line}\n- \`/workspaces/.pri`, true],
    ['a whole line and part of the closing sentence', `${line}\n\nThese are abs`, true],
    // No whole path yet: it may still turn out to be someone else's list.
    ['part of the first path', line.slice(0, 30), false],
    ['nothing after the heading', '', false],
  ])('takes the list away at %s', (_name, listed, complete) => {
    const content = `Notes${ATTACHED_FILES_SECTION_START}${listed}`;
    expect(withoutCutOffAttachedFilesList(content, files)).toEqual({ text: 'Notes', complete });
  });

  it('takes away a heading the cut landed in, and still reports the cut', () => {
    expect(withoutCutOffAttachedFilesList('Notes\n\n## Attached Files\n\nThe foll', files)).toEqual(
      {
        text: 'Notes',
        complete: false,
      }
    );
  });

  it('reads the path of a file stored without an upload id', () => {
    const content = `Notes${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/chart.png\` (4`;
    expect(withoutCutOffAttachedFilesList(content, [{ filename: 'chart.png' }])).toEqual({
      text: 'Notes',
      complete: true,
    });
  });

  it('keeps everything when no file was sent with the message', () => {
    const content = `Notes${ATTACHED_FILES_SECTION_START}${line.slice(0, 30)}`;
    expect(withoutCutOffAttachedFilesList(content, [])).toEqual(kept(content));
    // Control: the same text with a file sent is the generated list.
    expect(withoutCutOffAttachedFilesList(content, files).text).toBe('Notes');
  });
});

describe('contextTurns', () => {
  it('ignores row metadata that is not what the chat writes', () => {
    const [turn] = contextTurns(
      [
        message({
          id: 'u1',
          role: 'user',
          content: 'Hello',
          toolMetadata: { attachments: 'not a list', [SAM_NOTICE_METADATA_KEY]: 'not a notice' },
        }),
      ],
      'sess-1'
    );

    expect(turn?.item).toMatchObject({ kind: 'user_message', text: 'Hello', origin: 'user' });
    expect(turn?.item).not.toHaveProperty('attachments');
    expect(turn?.item).not.toHaveProperty('samNotice');
  });
});
