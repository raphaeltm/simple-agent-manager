import { describe, expect, it } from 'vitest';

import {
  fileFacts,
  fileTypeWord,
  formatMediaDuration,
} from '../../../../src/components/file-card/file-facts';
import {
  type CardFile,
  fileInfo,
  isVisualStill,
  stillKindOf,
} from '../../../../src/components/file-card/file-still';
import {
  DEFAULT_FILE_STILL_MAX_BYTES,
  FILE_STILL_MAX_BYTES,
} from '../../../../src/components/file-card/still-queue';
import { FILE_PREVIEW_INLINE_MAX_BYTES, formatFileSize } from '../../../../src/lib/file-utils';

const info = (name: string, mimeType: string) => fileInfo({ name, mimeType });

describe('formatMediaDuration', () => {
  it.each([
    [0, '0:00'],
    [7.4, '0:07'],
    // Rounded down, as the players do: a card and the player it opens read the same.
    [59.6, '0:59'],
    [60, '1:00'],
    [65, '1:05'],
    [725, '12:05'],
    [3723, '1:02:03'],
  ])('%s seconds reads %s', (seconds, text) => {
    expect(formatMediaDuration(seconds)).toBe(text);
  });

  it('says nothing for a length the browser could not tell', () => {
    for (const unknown of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1])
      expect(formatMediaDuration(unknown)).toBe('');
  });
});

describe('fileFacts', () => {
  const size = 2_400_000;

  it('puts a PDF page count between the type and the size', () => {
    expect(fileFacts(info('report.pdf', 'application/pdf'), size, { pages: 17 })).toBe(
      `PDF · 17 pages · ${formatFileSize(size)}`
    );
    expect(fileFacts(info('one.pdf', 'application/pdf'), size, { pages: 1 })).toBe(
      `PDF · 1 page · ${formatFileSize(size)}`
    );
  });

  it('puts a length there for a video and for a recording', () => {
    expect(fileFacts(info('walk.mp4', 'video/mp4'), size, { duration: 40 })).toBe(
      `Video · 0:40 · ${formatFileSize(size)}`
    );
    expect(fileFacts(info('note.mp3', 'audio/mpeg'), size, { duration: 22 })).toBe(
      `Audio · 0:22 · ${formatFileSize(size)}`
    );
  });

  it('leaves out what is not known instead of guessing', () => {
    expect(fileFacts(info('report.pdf', 'application/pdf'), size)).toBe(
      `PDF · ${formatFileSize(size)}`
    );
    expect(fileFacts(info('report.pdf', 'application/pdf'), undefined, { pages: 0 })).toBe('PDF');
    expect(fileFacts(info('walk.mp4', 'video/mp4'), 0, { duration: Number.NaN })).toBe('Video');
  });

  it('names any other type by its whole extension', () => {
    expect(fileTypeWord(info('numbers.xlsx', ''))).toBe('XLSX');
    expect(fileFacts(info('data.csv', 'text/csv'), 4096)).toBe(`CSV · ${formatFileSize(4096)}`);
    // No extension to go by: the type's own label.
    expect(fileTypeWord(info('README', 'text/plain'))).not.toBe('');
  });
});

describe('stillKindOf', () => {
  const library = { from: 'stored' as const, url: 'https://api.test/f/preview' };
  const remote = (name: string, mimeType: string, sizeBytes?: number): CardFile => ({
    name,
    mimeType,
    sizeBytes,
    source: library,
  });
  const local = (name: string, type: string, size = 10): CardFile => {
    const file = new File(['x'], name, { type });
    Object.defineProperty(file, 'size', { value: size });
    return { name, mimeType: type, source: { from: 'local', file } };
  };

  it('draws a Library picture, video and PDF within their ceilings', () => {
    expect(stillKindOf(remote('a.png', 'image/png', 5_000))).toBe('image');
    expect(stillKindOf(remote('a.mp4', 'video/mp4', 5_000))).toBe('video');
    expect(stillKindOf(remote('a.pdf', 'application/pdf', 5_000))).toBe('pdf');
    expect(stillKindOf(remote('a.png', 'image/png', FILE_STILL_MAX_BYTES))).toBe('image');
    expect(stillKindOf(remote('a.pdf', 'application/pdf', FILE_STILL_MAX_BYTES))).toBe('pdf');
    expect(stillKindOf(remote('a.mp4', 'video/mp4', FILE_PREVIEW_INLINE_MAX_BYTES))).toBe('video');
  });

  // A picture or a PDF is downloaded whole to be drawn: a card reads one only when it is small.
  it('does not download a Library picture or PDF above the card ceiling', () => {
    expect(FILE_STILL_MAX_BYTES).toBe(DEFAULT_FILE_STILL_MAX_BYTES);
    expect(DEFAULT_FILE_STILL_MAX_BYTES).toBe(3 * 1024 * 1024);
    expect(FILE_STILL_MAX_BYTES).toBeLessThan(FILE_PREVIEW_INLINE_MAX_BYTES);
    const over = FILE_STILL_MAX_BYTES + 1;
    expect(stillKindOf(remote('a.png', 'image/png', over))).toBeNull();
    expect(stillKindOf(remote('a.pdf', 'application/pdf', over))).toBeNull();
    // A video is asked for its head only, so it keeps the preview's ceiling.
    expect(stillKindOf(remote('a.mp4', 'video/mp4', over))).toBe('video');
  });

  it('reads no Library video above the inline ceiling', () => {
    const over = FILE_PREVIEW_INLINE_MAX_BYTES + 1;
    expect(stillKindOf(remote('a.mp4', 'video/mp4', over))).toBeNull();
    expect(stillKindOf(remote('a.png', 'image/png', over))).toBeNull();
    expect(stillKindOf(remote('a.pdf', 'application/pdf', over))).toBeNull();
  });

  it('does not read a PDF or a video whose size is unknown: the ceiling cannot be shown to hold', () => {
    expect(stillKindOf(remote('a.pdf', 'application/pdf'))).toBeNull();
    expect(stillKindOf(remote('a.mp4', 'video/mp4'))).toBeNull();
    // A picture of unknown size was shown before cards read anything else, and still is.
    expect(stillKindOf(remote('a.png', 'image/png'))).toBe('image');
  });

  it('reads nothing without a source, whatever the type', () => {
    expect(stillKindOf({ name: 'a.png', mimeType: 'image/png', sizeBytes: 10 })).toBeNull();
    expect(stillKindOf({ name: 'a.pdf', mimeType: 'application/pdf' })).toBeNull();
  });

  it('draws nothing for a type that is not a picture, a video or a PDF', () => {
    expect(stillKindOf(remote('a.csv', 'text/csv', 10))).toBeNull();
    expect(stillKindOf(remote('a.zip', 'application/zip', 10))).toBeNull();
    // A stored recording is not read for a card, and the API does not serve SVG.
    expect(stillKindOf(remote('a.mp3', 'audio/mpeg', 10))).toBeNull();
    expect(stillKindOf(remote('a.svg', 'image/svg+xml', 10))).toBeNull();
  });

  it('goes by the filename when the stored type says nothing', () => {
    expect(stillKindOf(remote('scan.pdf', 'application/octet-stream', 10))).toBe('pdf');
  });

  it('reads a local file freely, except a PDF above the ceiling, which must be parsed', () => {
    const over = FILE_PREVIEW_INLINE_MAX_BYTES + 1;
    expect(stillKindOf(local('a.png', 'image/png', over))).toBe('image');
    expect(stillKindOf(local('a.mp4', 'video/mp4', over))).toBe('video');
    expect(stillKindOf(local('a.mp3', 'audio/mpeg', over))).toBe('audio');
    expect(stillKindOf(local('a.pdf', 'application/pdf', 10))).toBe('pdf');
    // A local PDF costs no download, so it keeps the wider ceiling.
    expect(stillKindOf(local('a.pdf', 'application/pdf', FILE_STILL_MAX_BYTES + 1))).toBe('pdf');
    expect(stillKindOf(local('a.pdf', 'application/pdf', over))).toBeNull();
  });

  it('counts a picture and a video as pictures, a PDF and a recording as cards', () => {
    expect(isVisualStill('image')).toBe(true);
    expect(isVisualStill('video')).toBe(true);
    expect(isVisualStill('pdf')).toBe(false);
    expect(isVisualStill('audio')).toBe(false);
    expect(isVisualStill(null)).toBe(false);
  });
});
