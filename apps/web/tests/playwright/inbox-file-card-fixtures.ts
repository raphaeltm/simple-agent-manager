/**
 * Mock data for the Inbox v2 slice 3 audit: a file shows as what it is. Real bytes where the
 * browser has to draw something (a PDF's cover, a video's frame), layered over the slice 1 and 2
 * fixtures.
 */
import type { Page } from '@playwright/test';

import { buildPdf, WEBM_CLIP } from './fixtures/file-card-media';
import {
  conversation,
  file,
  FILE_CONVERSATIONS,
  FILES,
  fileState,
  item,
  picture,
  response,
  setupInboxFileMocks,
} from './inbox-files-updates-fixtures';

/** Another site an agent's text points an image at. Nothing may ever be requested from it. */
export const TRACKER_HOST = 'tracker.example';

const LONG_CAPTION =
  'The failure on 24 December as it looked on a phone, after the agent answered in the chat and nothing reached the inbox: note the empty state under the composer, the count that did not change and the missing file, all of which the proposal sets out to fix in slices one to three';

Object.assign(FILES, {
  // Drawn by the browser's PDF engine: three pages, so the card can say so.
  FPDF3: {
    filename: 'inbox-v2-proposal.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 2_560_000,
    body: buildPdf(3, 'Inbox v2 proposal'),
  },
  FPDF1: {
    filename: 'one-page-summary.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 48_000,
    body: buildPdf(1, 'Summary'),
  },
  // Says it is a PDF and is not one: the card keeps its icon.
  FPDFBAD: {
    filename: 'damaged-export.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 12_000,
    body: Buffer.from('this is not a PDF'),
  },
  FCLIP: {
    filename: 'walkthrough.webm',
    mimeType: 'video/webm',
    sizeBytes: 6_600_000,
    body: WEBM_CLIP,
  },
  // Over the 10 MB ceiling: never read for a card.
  FBIGPIC: {
    filename: 'full-resolution-scan.png',
    mimeType: 'image/png',
    sizeBytes: 24_000_000,
    svg: picture(4000, 3000, '#402020', 'Never loaded for a card'),
  },
  FBIGVID: {
    filename: 'screen-recording-full.webm',
    mimeType: 'video/webm',
    sizeBytes: 48_000_000,
    body: WEBM_CLIP,
  },
  FSQUARE: {
    filename: 'chart.png',
    mimeType: 'image/png',
    sizeBytes: 88_000,
    svg: picture(800, 800, '#1d3b4a', 'The chart'),
  },
});

/** Every kind of card at once, with a picture in the text and an image from another site. */
export const MEDIA = item({
  ref: 'ask:media',
  title: 'Review the walkthrough and the proposal',
  body: [
    'This is what you saw on 24 December:',
    '![The failure, on a phone](library:FTALL)',
    'The proposal fixes it in five slices. The walkthrough shows the first three.',
    `Tracked elsewhere: ![a status badge](https://${TRACKER_HOST}/badge.png?reader=1)`,
  ].join('\n\n'),
  links: [
    file('FPDF3', 'The proposal'),
    file('FCLIP', 'Walkthrough'),
    file('FWIDE', 'Desktop'),
    file('FTALL', 'Phone'),
    file('FCSV', 'Raw numbers'),
  ],
});

/** Pictures in the text of a response: a pair, a document, a long caption, a missing file. */
export const EMBEDS = item({
  ref: 'ask:embeds',
  title: 'Before and after, in the text',
  body: 'Two renderings to compare, then the numbers.',
});

/** A PDF far below the fold: nothing of it may load until the reader scrolls to it. */
export const LATE_PDF = item({
  ref: 'ask:late-pdf',
  title: 'A long response with the proposal at the end',
  body: 'Where is the proposal?',
});

/** What is too large, or cannot be drawn: each stays a card that still opens. */
export const FALLBACKS = item({
  ref: 'ask:fallbacks',
  title: 'Large and damaged files',
  body: 'None of these can be drawn in place. Each one still opens.',
  links: [
    file('FBIGPIC', 'Full-resolution scan'),
    file('FBIGVID', 'Full screen recording'),
    file('FPDFBAD', 'Damaged export'),
    file('FLONG', 'A very large proposal'),
    file('FVIDEO', 'A video this browser cannot play'),
  ],
});

Object.assign(FILE_CONVERSATIONS, {
  'ask:media': conversation({
    responses: [
      response('c-1', 'One more picture, alone, and the one-page summary.', 12, [
        file('FSQUARE', 'The chart'),
        file('FPDF1', 'Summary'),
      ]),
    ],
  }),
  'ask:embeds': conversation({
    responses: [
      response(
        'c-1',
        [
          'Before and after:',
          '![Before](library:FWIDE)\n![After](library:FSQUARE)',
          'The walkthrough, from 0:00:',
          '![Walkthrough](library:FCLIP)',
          `![${LONG_CAPTION}](library:FTALL)`,
          'The numbers are in the proposal:',
          '![The proposal](library:FPDF3)',
          'And one I deleted since:',
          '![The old chart](library:FGONE)',
          '![Not yours to see](library:FDENIED)',
        ].join('\n\n'),
        10
      ),
    ],
  }),
  'ask:late-pdf': conversation({
    // The item opens at the top of this response; its file is 28 paragraphs further down.
    responses: [
      response(
        'c-1',
        Array.from(
          { length: 28 },
          (_, index) =>
            `Paragraph ${index + 1}: the proposal is attached at the end of this response.`
        ).join('\n\n'),
        10,
        [file('FPDF3', 'The proposal')]
      ),
    ],
  }),
  'ask:fallbacks': conversation({}),
});

const CARD_ITEMS = [MEDIA, EMBEDS, LATE_PDF, FALLBACKS];

export function fileCardState() {
  const state = fileState();
  return { ...state, items: [...CARD_ITEMS, ...state.items] as typeof state.items };
}

/** The requests the page made, by kind, recorded from before the page loads. */
export function watchRequests(page: Page) {
  const urls: string[] = [];
  page.on('request', (request) => urls.push(request.url()));
  return {
    /** The PDF engine's own chunk and its worker. */
    pdfEngine: () => urls.filter((url) => /\/assets\/pdf[^/]*\.m?js/.test(url)),
    previewsOf: (fileId: string) =>
      urls.filter((url) => new URL(url).pathname.endsWith(`/library/${fileId}/preview`)),
    to: (host: string) => urls.filter((url) => new URL(url).hostname === host),
  };
}

export async function openFileCardItem(page: Page, ref: string) {
  await setupInboxFileMocks(page, fileCardState());
  // Anything asked of the other site is answered, so a request there would be a real one.
  await page.route(`https://${TRACKER_HOST}/**`, (route) =>
    route.fulfill({ status: 200, contentType: 'image/svg+xml', body: picture(40, 40, '#f00', '') })
  );
  await page.goto(`/inbox?${new URLSearchParams({ item: ref, project: 'p-billing' }).toString()}`);
}
