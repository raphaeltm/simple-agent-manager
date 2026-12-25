/**
 * Files a person sent, shown again under their message (chat) and their reply (inbox). The chat
 * rows are built the way the chat builds them, from a persisted API message through the real
 * converter, so a converter or a call site that drops the files fails here.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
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
const { ReplyTurn } = await import('../../../src/components/inbox/InboxConversationTurns');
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
const archive = {
  uploadId: 'U-ZIP',
  filename: 'logs.zip',
  size: 9_000,
  contentType: 'application/zip',
};
const fileUrl = (uploadId: string) =>
  `${API_URL}/api/projects/p1/sessions/sess-1/attachments/${uploadId}`;

const AGENT_COPY = `Compare these

## Attached Files

The following files have been uploaded to the workspace:
- \`/workspaces/.private/U-PIC/chart.png\` (40000 bytes, image/png)

These are absolute paths inside your workspace container, outside the repository.
`;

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
          content: '\n\n## Attached Files\n\n- `/workspaces/.private/U-PIC/chart.png`\n',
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
    expect(viewer.getAllByRole('link', { name: 'Download logs.zip' }).length).toBeGreaterThan(0);
  });

  it('offers a download when the API will not show the file in place', async () => {
    heads[fileUrl('U-PDF')] = 400;
    wrap(<SentAttachments projectId="p1" sessionId="sess-1" attachments={[report]} />);

    fireEvent.click(screen.getByRole('button', { name: /^Open report\.pdf/ }));

    const viewer = within(await screen.findByTestId('sent-attachment-viewer'));
    expect(await viewer.findByText("This file can't be shown here")).toBeVisible();
    expect(viewer.queryByTitle(/Preview of/)).toBeNull();
  });

  it('lists the files without opening them when the chat is not known', () => {
    wrap(<SentAttachments projectId="p1" sessionId={null} attachments={[report]} />);
    screenEdge.reveal();

    expect(screen.getByTestId('sent-attachment').textContent).toContain('report.pdf');
    expect(screen.queryByRole('button')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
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

describe('the Library preview', () => {
  it('opens a recording in the audio player, by type or by name', () => {
    expect(previewKindOf({ mimeType: 'audio/mpeg', filename: 'a.mp3' })).toBe('audio');
    expect(previewKindOf({ mimeType: 'application/octet-stream', filename: 'a.m4a' })).toBe(
      'audio'
    );
    expect(previewKindOf({ mimeType: 'application/octet-stream', filename: 'a.zip' })).toBe('none');
  });
});
