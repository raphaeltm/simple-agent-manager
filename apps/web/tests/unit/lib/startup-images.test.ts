import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Both images load on every first visit, before the page is useful. They were once 512 px and
 * 1024 px wide, 274 kB together. On a 3x screen the tab icon needs 48 px and the largest head
 * (`SamHero.tsx`, 112 px) needs 336; at 384 px Chrome also keeps the small heads sharp.
 * Resize from the originals: `icons/icon-512.png` and `assets/images/sam-head.png`.
 */
const STARTUP_IMAGES = [
  { file: 'favicon.png', width: 48, maxBytes: 8_000 },
  { file: 'sam-head.png', width: 384, maxBytes: 40_000 },
];

describe('images loaded on every first visit', () => {
  it.each(STARTUP_IMAGES)('$file is $width px wide and small', ({ file, width, maxBytes }) => {
    const png = readFileSync(resolve(__dirname, '../../../public', file));

    // A PNG starts with its signature, then the IHDR chunk: width at byte 16, height at 20.
    expect(png.toString('latin1', 1, 4)).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([width, width]);
    expect(png.byteLength).toBeLessThanOrEqual(maxBytes);
  });

  it('keeps the head transparent, so it has no box around it on the dark pages', () => {
    const png = readFileSync(resolve(__dirname, '../../../public/sam-head.png'));

    // A palette PNG (colour type 3, byte 25) stores its transparency in a tRNS chunk.
    expect(png[25]).toBe(3);
    expect(png.includes('tRNS')).toBe(true);
  });
});
