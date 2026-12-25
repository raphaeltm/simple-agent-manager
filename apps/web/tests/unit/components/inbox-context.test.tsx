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

let at = 1_759_000_000_000;
function message(over: Partial<InboxContextMessage> & { id: string }): InboxContextMessage {
  at += 1_000;
  return { role: 'assistant', content: over.id, createdAt: at, truncated: false, ...over };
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

  it("draws the person's message as their bubble, with no role label", async () => {
    const body = await openContext(
      contextOf([message({ id: 'u1', role: 'user', content: 'Use the second chart.' })])
    );

    const bubble = document.querySelector<HTMLElement>('.glass-msg-user');
    expect(bubble?.textContent).toContain('Use the second chart.');
    expect(body.queryByText(/^You:/)).not.toBeInTheDocument();
    expect(body.queryByText(/^Agent:/)).not.toBeInTheDocument();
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

  it('says when only the start of a message is shown, and links to the chat', async () => {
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

    expect(body.getByText('Since it asked')).toBeVisible();
    expect(body.getByText('migration').tagName).toBe('EM');
    expect(body.getByTestId('inbox-context-tool-runs')).toHaveTextContent('41 tool runs and more');
    expect(body.queryByText('Nothing yet.')).not.toBeInTheDocument();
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
