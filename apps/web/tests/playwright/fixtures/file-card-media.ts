/**
 * Real bytes for the file card audits: a PDF the browser's PDF engine can open and a video the
 * browser can decode, so a cover and a frame are really drawn rather than assumed.
 */

/** A 96x54, four-second VP8 clip (Playwright's Chromium does not decode H.264). */
export const WEBM_CLIP = Buffer.from(
  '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',
  'base64'
);
export const WEBM_CLIP_SECONDS = 4;

/** A PDF of `pages` US-letter pages: a coloured band with `title`, then grey lines of "text". */
export function buildPdf(pages: number, title: string): Buffer {
  const safeTitle = title.replace(/[()\\]/g, '');
  const objects: string[] = [];
  const kids = Array.from({ length: pages }, (_, index) => `${4 + index * 2} 0 R`).join(' ');
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  for (let index = 0; index < pages; index += 1) {
    const lines = Array.from(
      { length: 14 },
      (_, line) => `48 ${640 - line * 34} ${line % 4 === 3 ? 300 : 516} 12 re f`
    ).join('\n');
    const stream = [
      '0.07 0.23 0.17 rg 0 692 612 100 re f',
      `1 1 1 rg BT /F1 28 Tf 48 730 Td (${safeTitle} ${index + 1}) Tj ET`,
      '0.78 0.8 0.79 rg',
      lines,
    ].join('\n');
    objects[4 + index * 2] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + index * 2} 0 R ` +
      '/Resources << /Font << /F1 3 0 R >> >> >>';
    objects[5 + index * 2] =
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  }
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let number = 1; number < objects.length; number += 1) {
    offsets[number] = Buffer.byteLength(out);
    out += `${number} 0 obj\n${objects[number]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let number = 1; number < objects.length; number += 1)
    out += `${String(offsets[number]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
