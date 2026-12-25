/**
 * Files a person sent, shown again under their message (chat) and their reply (inbox). The chat
 * rows are built the way the chat builds them, from a persisted API message through the real
 * converter, so a converter or a call site that drops the files fails here.
 */
import {
  ATTACHED_FILES_SECTION_END,
  ATTACHED_FILES_SECTION_START,
} from '@simple-agent-manager/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FILE_STILL_MAX_BYTES,
  resetStillTurnsForTests,
} from '../../../src/components/file-card/still-queue';
import type { ChatMessageResponse } from '../../../src/lib/api';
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
const { AcpConversationItemView } =
  await import('../../../src/components/project-message-view/AcpConversationItemView');
const { chatMessagesToConversationItems } =
  await import('../../../src/components/project-message-view/types');
const { SentAttachments } =
  await import('../../../src/components/sent-attachments/SentAttachments');
const { SentAttachmentViewerHost } =
  await import('../../../src/components/sent-attachments/SentAttachmentViewerHost');
const { ReplyTurn } = await import('../../../src/components/inbox/InboxConversationTurns');
const { MarkdownEmbedScope } = await import('../../../src/components/markdown/MarkdownEmbeds');
const { previewKindOf } = await import('../../../src/components/library/FilePreviewContent');
const { API_URL } = await import('../../../src/lib/api/client');

const picture = {
  uploadId: 'U-PIC',
  filename: 'chart.png',
  size: 40_000,
  contentType: 'image/png',
};
const report = {
  uploadId: 'U-PDF',
  filename: 'report.pdf',
  size: 2_400_000,
  contentType: 'application/pdf',
};
const memo = { uploadId: 'U-MP3', filename: 'memo.mp3', size: 1_100_000, contentType: '' };
const clip = { uploadId: 'U-VID', filename: 'clip.webm', size: 5_000, contentType: 'video/webm' };
const archive = {
  uploadId: 'U-ZIP',
  filename: 'logs.zip',
  size: 9_000,
  contentType: 'application/zip',
};
const fileUrl = (uploadId: string) =>
  `${API_URL}/api/projects/p1/sessions/sess-1/attachments/${uploadId}`;

/** The generated list for the picture, as the API appends it to the agent's copy. */
const PICTURE_LIST = `${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/U-PIC/chart.png\` (40000 bytes, image/png)\n${ATTACHED_FILES_SECTION_END}`;
const AGENT_COPY = `Compare these${PICTURE_LIST}`;

function rowFor(overrides: Partial<ChatMessageResponse>) {
  const [item] = chatMessagesToConversationItems([
    {
      id: 'msg-1',
      sessionId: 'sess-1',
      role: 'user',
      content: AGENT_COPY,
      toolMetadata: null,
      createdAt: 1_759_000_000_000,
      ...overrides,
    },
  ]);
  if (!item) throw new Error('converter produced no item');
  return item;
}

function wrap(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

let screenEdge: ReturnType<typeof installIntersectionObserver>;
let fetchMock: ReturnType<typeof vi.fn>;
/** What a HEAD for each URL answers. */
let heads: Record<string, number>;

beforeEach(() => {
  resetStillTurnsForTests();
  screenEdge = installIntersectionObserver();
  heads = {};
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method !== 'HEAD') throw new Error(`unexpected read of ${url}`);
    return new Response(null, { status: heads[url] ?? 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a chat message sent with files', () => {
  it('shows the person’s text and a card per file, not the agent’s list of paths', () => {
    wrap(
      <AcpConversationItemView
        serverTextToSpeech
        projectId="p1"
        item={rowFor({ toolMetadata: { userId: 'u1', attachments: [picture, report] } })}
      />
    );

    const bubble = document.querySelector<HTMLElement>('.glass-msg-user')!;
    expect(bubble.textContent).toContain('Compare these');
    expect(document.body.textContent).not.toContain('/workspaces/.private');
    expect(document.body.textContent).not.toContain('Attached Files');
    const cards = within(screen.getByRole('list', { name: 'Files sent with this message' }));
    expect(cards.getByRole('button', { name: /^Open chart\.png, PNG/ })).toBeVisible();
    expect(cards.getByRole('button', { name: 'Open report.pdf, PDF · 2.3 MB' })).toBeVisible();
  });

  it('leaves a message without files as it was written, heading included', () => {
    wrap(<AcpConversationItemView serverTextToSpeech projectId="p1" item={rowFor({})} />);

    expect(document.querySelector('.glass-msg-user')!.textContent).toContain('Attached Files');
    expect(screen.queryByTestId('sent-attachments')).toBeNull();
  });

  it('shows the files of a message that was only files', () => {
    wrap(
      <AcpConversationItemView
        serverTextToSpeech
        projectId="p1"
        item={rowFor({
          content: PICTURE_LIST,
          toolMetadata: { attachments: [picture] },
        })}
      />
    );

    expect(document.querySelector('.glass-msg-user')).toBeNull();
    expect(screen.getAllByTestId('sent-attachment')).toHaveLength(1);
  });

  it('shows the files it can read from a list with a damaged entry', () => {
    wrap(
      <AcpConversationItemView
        serverTextToSpeech
        projectId="p1"
        item={rowFor({
          toolMetadata: { attachments: [null, { filename: 'no-id.png' }, 'x', report] },
        })}
      />
    );

    expect(screen.getAllByTestId('sent-attachment')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /^Open report\.pdf/ })).toBeVisible();
  });

  it('keeps a first message whole when the person typed the generated heading themselves', () => {
    // Stored as typed, with no generated list: the heading and its sentence are their words.
    const typed =
      'Mine\n\n## Attached Files\n\nThe following files have been uploaded to the workspace:\nnone yet';
    wrap(
      <AcpConversationItemView
        serverTextToSpeech
        projectId="p1"
        item={rowFor({ content: typed, toolMetadata: { attachments: [picture] } })}
      />
    );

    expect(document.querySelector('.glass-msg-user')!.textContent).toContain('none yet');
    expect(screen.getAllByTestId('sent-attachment')).toHaveLength(1);
  });

  it('hides no words of the person’s own behind a list they wrote to look generated', () => {
    // A first message is stored as typed, and its author knows the upload id. The heading and
    // a real-looking line do not make it the generated list: that ends with its own sentence.
    const crafted = `Please review.${ATTACHED_FILES_SECTION_START}- \`/workspaces/.private/U-PIC/chart.png\` (40000 bytes, image/png)\nAlso do something only the agent should read.`;
    wrap(
      <AcpConversationItemView
        serverTextToSpeech
        projectId="p1"
        item={rowFor({ content: crafted, toolMetadata: { attachments: [picture] } })}
      />
    );

    expect(document.querySelector('.glass-msg-user')!.textContent).toContain(
      'Also do something only the agent should read.'
    );
  });

  it('keeps the whole text when the files are not a list it can read', () => {
    wrap(
      <AcpConversationItemView
        serverTextToSpeech
        projectId="p1"
        item={rowFor({ toolMetadata: { attachments: {} } })}
      />
    );

    // No cards to stand in for the list, so the list is what the person reads.
    expect(screen.queryByTestId('sent-attachments')).toBeNull();
    expect(document.querySelector('.glass-msg-user')!.textContent).toContain('Attached Files');
  });

  it('keeps the whole text where there is no project to read the files from', () => {
    wrap(
      <AcpConversationItemView
        serverTextToSpeech
        item={rowFor({ toolMetadata: { attachments: [picture] } })}
      />
    );

    expect(screen.queryByTestId('sent-attachments')).toBeNull();
    expect(document.querySelector('.glass-msg-user')!.textContent).toContain('chart.png');
  });
});

describe('SentAttachments', () => {
  it('reads a picture from the chat it was sent in, once the card is on screen', () => {
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[picture]} />);
    expect(document.querySelector('img')).toBeNull();

    screenEdge.reveal();

    expect(document.querySelector('img')!.getAttribute('src')).toBe(
      `${fileUrl('U-PIC')}?maxBytes=${FILE_STILL_MAX_BYTES}`
    );
  });

  it('opens a picture again in the viewer, with a download', async () => {
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[picture, report]} />);

    fireEvent.click(screen.getByRole('button', { name: /^Open chart\.png/ }));

    const viewer = within(await screen.findByTestId('sent-attachment-viewer'));
    expect(viewer.getByRole('heading', { name: 'chart.png' })).toBeVisible();
    // The picture is hidden until it has loaded, so it is found by its alt text, not its role.
    await waitFor(() =>
      expect(viewer.getByAltText('chart.png').getAttribute('src')).toBe(fileUrl('U-PIC'))
    );
    expect(fetchMock).toHaveBeenCalledWith(fileUrl('U-PIC'), {
      method: 'HEAD',
      credentials: 'include',
    });
    expect(viewer.getByRole('link', { name: 'Download chart.png' }).getAttribute('href')).toBe(
      `${fileUrl('U-PIC')}?download=1`
    );
    // Two files: the viewer pages between them.
    expect(viewer.getByText('1 of 2')).toBeVisible();
  });

  it('plays a recording whose type the upload did not state', async () => {
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[memo]} />);

    fireEvent.click(screen.getByRole('button', { name: /^Open memo\.mp3, Audio/ }));

    const player = await screen.findByTestId('audio-preview');
    expect(player.getAttribute('src')).toBe(fileUrl('U-MP3'));
  });

  it('puts pictures first, and the viewer pages in the order shown', async () => {
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[archive, picture]} />);

    const shown = screen.getAllByTestId('sent-attachment');
    expect(shown.map((item) => item.getAttribute('title'))).toEqual(['chart.png', 'logs.zip']);
    fireEvent.click(shown[0]!);

    const viewer = within(await screen.findByTestId('sent-attachment-viewer'));
    expect(viewer.getByRole('heading', { name: 'chart.png' })).toBeVisible();
    expect(viewer.getByText('1 of 2')).toBeVisible();
    fireEvent.click(viewer.getByRole('button', { name: 'Next attachment' }));
    expect(viewer.getByRole('heading', { name: 'logs.zip' })).toBeVisible();
  });

  it.each([
    ['a recording', memo, () => screen.findByTestId('audio-preview')],
    ['a video', clip, () => screen.findByTestId('video-preview')],
    [
      'a PDF',
      report,
      () =>
        waitFor(() => {
          const frame = document.querySelector('iframe');
          if (!frame) throw new Error('no PDF frame yet');
          return frame;
        }),
    ],
  ])('lets the keyboard reach the player of %s sent alone', async (_what, file, player) => {
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[file]} />);
    fireEvent.click(screen.getByTestId('sent-attachment'));
    expect(await player()).not.toBeNull();
    const close = screen.getByRole('button', { name: 'Close preview' });
    close.focus();

    // One file: no paging buttons after the player, so Close is the last button. Tab from it
    // must be left to the browser, which moves on to the player; wrapping would skip it.
    const leftToTheBrowser = fireEvent.keyDown(close, { key: 'Tab' });

    expect(leftToTheBrowser).toBe(true);
    expect(document.activeElement).toBe(close);
  });

  it('leaves Tab to the browser while focus is in a player’s own controls', async () => {
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[clip]} />);
    fireEvent.click(screen.getByTestId('sent-attachment'));
    const player = await screen.findByTestId('video-preview');
    // Focus on the player or on a button inside it reads as the player itself. jsdom does not
    // focus a media element, so say where focus is.
    const focus = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(player);
    try {
      // The player is the last control here, and its own buttons come after this Tab.
      expect(fireEvent.keyDown(player, { key: 'Tab' })).toBe(true);
    } finally {
      focus.mockRestore();
    }
  });

  it('wraps from Close to the first control when a picture sent alone has no player', async () => {
    // Control for the cases above: with nothing after Close, Tab wraps.
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[picture]} />);
    fireEvent.click(screen.getByTestId('sent-attachment'));
    const viewer = within(await screen.findByTestId('sent-attachment-viewer'));
    const close = viewer.getByRole('button', { name: 'Close preview' });
    close.focus();

    const leftToTheBrowser = fireEvent.keyDown(close, { key: 'Tab' });

    expect(leftToTheBrowser).toBe(false);
    expect(document.activeElement).toBe(viewer.getByRole('link', { name: 'Download chart.png' }));
  });

  it('says a file is no longer available when its copy is gone', async () => {
    heads[fileUrl('U-PIC')] = 404;
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[picture]} />);

    fireEvent.click(screen.getByRole('button', { name: /^Open chart\.png/ }));

    const viewer = within(await screen.findByTestId('sent-attachment-viewer'));
    expect(await viewer.findByText('No longer available')).toBeVisible();
    expect(viewer.queryByAltText('chart.png')).toBeNull();
    // Nothing is left to download, so no link offers it.
    expect(viewer.queryByTestId('sent-attachment-download')).toBeNull();
    // Control: the frame is there and can be closed.
    expect(viewer.getByRole('button', { name: 'Close preview' })).toBeVisible();
  });

  it('offers a download for a kind it has no player for, asking only whether it is kept', async () => {
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[archive]} />);

    fireEvent.click(screen.getByRole('button', { name: /^Open logs\.zip/ }));

    const viewer = within(await screen.findByTestId('sent-attachment-viewer'));
    expect(await viewer.findByText('Download it to open it.')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledWith(`${fileUrl('U-ZIP')}?download=1`, {
      method: 'HEAD',
      credentials: 'include',
    });
    expect(viewer.getByText('No preview for this file type')).toBeVisible();
    // One download on the screen: the body offers it, so the header leaves its own out.
    expect(viewer.getAllByRole('link', { name: 'Download logs.zip' })).toHaveLength(1);
  });

  it('offers a download when the API will not show the file in place', async () => {
    heads[fileUrl('U-PDF')] = 400;
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[report]} />);

    fireEvent.click(screen.getByRole('button', { name: /^Open report\.pdf/ }));

    const viewer = within(await screen.findByTestId('sent-attachment-viewer'));
    expect(await viewer.findByText("This file can't be shown here")).toBeVisible();
    expect(viewer.queryByTitle(/Preview of/)).toBeNull();
    const links = viewer.getAllByRole('link', { name: 'Download report.pdf' });
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute('href')).toBe(`${fileUrl('U-PDF')}?download=1`);
  });

  it('lets the person try again when the file could not be checked, and shows it once it can', async () => {
    heads[fileUrl('U-PIC')] = 500;
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[picture]} />);

    fireEvent.click(screen.getByRole('button', { name: /^Open chart\.png/ }));

    const viewer = within(await screen.findByTestId('sent-attachment-viewer'));
    expect(await viewer.findByText('This file could not be loaded')).toBeVisible();
    expect(viewer.getAllByRole('link', { name: 'Download chart.png' })).toHaveLength(1);
    heads[fileUrl('U-PIC')] = 200;
    fireEvent.click(viewer.getByRole('button', { name: 'Try again' }));

    expect((await viewer.findByAltText('chart.png')).getAttribute('src')).toBe(fileUrl('U-PIC'));
    expect(viewer.queryByText('This file could not be loaded')).toBeNull();
  });

  it('says which file the viewer paged to, for someone who cannot see it', async () => {
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[picture, archive]} />);

    fireEvent.click(screen.getByRole('button', { name: /^Open chart\.png/ }));

    const viewer = within(await screen.findByTestId('sent-attachment-viewer'));
    const position = viewer.getByText('1 of 2', { exact: false }).closest('[aria-live]')!;
    expect(position.textContent).toBe('chart.png, 1 of 2');
    fireEvent.click(viewer.getByRole('button', { name: 'Next attachment' }));
    expect(position.textContent).toBe('logs.zip, 2 of 2');
  });

  it('lists the files without opening them when the chat is not known', () => {
    wrap(<SentAttachments projectId="p1" sessionId={null} attachments={[report]} />);
    screenEdge.reveal();

    expect(screen.getByTestId('sent-attachment').textContent).toContain('report.pdf');
    expect(screen.queryByRole('button')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the viewer of a file sent in the chat', () => {
  /** A message row the chat list can stop drawing, as it does for rows far from the screen. */
  function Row({ drawn }: { drawn: boolean }) {
    return drawn ? (
      <SentAttachments projectId="p1" sessionId="sess-1" attachments={[picture, archive]} />
    ) : null;
  }
  const tree = (drawn: boolean, hosted: boolean) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const row = <Row drawn={drawn} />;
    return (
      <QueryClientProvider client={client}>
        {hosted ? <SentAttachmentViewerHost>{row}</SentAttachmentViewerHost> : row}
      </QueryClientProvider>
    );
  };

  it('stays open when the list stops drawing the message that opened it', async () => {
    const view = render(tree(true, true));
    fireEvent.click(screen.getByRole('button', { name: /^Open chart\.png/ }));
    await screen.findByTestId('sent-attachment-viewer');

    view.rerender(tree(false, true));

    // The row is gone; the viewer is not, and it still pages and closes.
    expect(screen.queryByTestId('sent-attachments')).toBeNull();
    const viewer = within(screen.getByTestId('sent-attachment-viewer'));
    expect(viewer.getByRole('heading', { name: 'chart.png' })).toBeVisible();
    fireEvent.click(viewer.getByRole('button', { name: 'Next attachment' }));
    expect(viewer.getByRole('heading', { name: 'logs.zip' })).toBeVisible();
    fireEvent.click(viewer.getByRole('button', { name: 'Close preview' }));
    expect(screen.queryByTestId('sent-attachment-viewer')).toBeNull();
  });

  it('would close with its message without a host above the list', async () => {
    // Control: the same steps with the viewer kept by the row itself.
    const view = render(tree(true, false));
    fireEvent.click(screen.getByRole('button', { name: /^Open chart\.png/ }));
    await screen.findByTestId('sent-attachment-viewer');

    view.rerender(tree(false, false));

    expect(screen.queryByTestId('sent-attachment-viewer')).toBeNull();
  });
});

describe('an inbox reply', () => {
  const reply = {
    id: 'm1',
    content: `**Use** the second one\n- keep the legend${AGENT_COPY.slice('Compare these'.length)}`,
    createdAt: Date.now() - 60_000,
    userId: 'me',
    attachments: [picture],
  };

  it('renders the person’s markdown and their files as cards', () => {
    wrap(
      <ReplyTurn
        projectId="p1"
        sessionId="sess-1"
        reply={reply}
        turnKey="reply:m1"
        viewerId="me"
        names={new Map()}
        now={Date.now()}
      />
    );

    const text = screen.getByTestId('inbox-reply-text');
    expect(within(text).getByText('Use').tagName).toBe('STRONG');
    expect(within(text).getByRole('listitem').textContent).toBe('keep the legend');
    expect(text.textContent).not.toContain('Attached Files');
    expect(
      within(screen.getByRole('list', { name: 'Files you sent with this reply' })).getByRole(
        'button',
        { name: /^Open chart\.png/ }
      )
    ).toBeVisible();
  });
});

describe('the line breaks typed in an inbox reply', () => {
  const turn = (content: string) => (
    <MemoryRouter>
      <MarkdownEmbedScope projectId="p1">
        <ReplyTurn
          projectId="p1"
          sessionId="sess-1"
          reply={{
            id: 'm1',
            content,
            createdAt: Date.now() - 60_000,
            userId: 'me',
            attachments: [],
          }}
          turnKey="reply:m1"
          viewerId="me"
          names={new Map()}
          now={Date.now()}
        />
      </MarkdownEmbedScope>
    </MemoryRouter>
  );
  const breaksIn = (selector: string) =>
    screen.getByTestId('inbox-reply-text').querySelector(selector)!.querySelectorAll('br').length;

  it('are kept in a paragraph', () => {
    wrap(turn('first line\nsecond line\nthird line'));

    expect(breaksIn('p')).toBe(2);
  });

  it('are kept in a list item', () => {
    wrap(turn('- keep the legend\n  on the left\n- drop the grid'));

    const [first, second] = [...screen.getByTestId('inbox-reply-text').querySelectorAll('li')];
    expect(first!.querySelectorAll('br')).toHaveLength(1);
    expect(first!.textContent).toContain('on the left');
    expect(second!.querySelectorAll('br')).toHaveLength(0);
  });

  it('are kept in a paragraph that also holds an embedded file', () => {
    wrap(turn('See this\n![the chart](library:01MANNGVRH8DJSMWSQR0BE7BAA)\nand tell me'));

    // Not a <p>: a card is not phrasing content. The breaks are there all the same.
    expect(breaksIn('[data-testid=markdown-embeds]')).toBe(2);
  });

  it('leave two pictures written on two lines side by side', () => {
    wrap(
      turn('![one](library:01MANNGVRH8DJSMWSQR0BE7BAA)\n![two](library:01MANNGXBW4MKGXRBB8748CBG6)')
    );

    const embeds = screen.getByTestId('markdown-embeds');
    expect(embeds.className).toContain('grid-cols-2');
    // The break between them is still there for a reader of the markup, and takes no cell.
    expect(embeds.className).toContain('[&>br]:hidden');
  });

  it('leave code as it was written and still let a blank line start a paragraph', () => {
    wrap(turn('one\n\ntwo\n\n```\na\nb\n```'));

    const text = screen.getByTestId('inbox-reply-text');
    expect(text.querySelectorAll('p')).toHaveLength(2);
    expect(text.querySelectorAll('br')).toHaveLength(0);
    expect(text.querySelector('pre')!.textContent).toContain('a');
  });
});

describe('the Library preview', () => {
  it('opens a recording in the audio player, by type or by name', () => {
    expect(previewKindOf({ mimeType: 'audio/mpeg', filename: 'a.mp3' })).toBe('audio');
    expect(previewKindOf({ mimeType: 'application/octet-stream', filename: 'a.m4a' })).toBe(
      'audio'
    );
    expect(previewKindOf({ mimeType: 'application/octet-stream', filename: 'a.zip' })).toBe('none');
  });
});
