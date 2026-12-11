/**
 * Read a stream into one buffer, cancelling it as soon as more than `capBytes` arrive, so the
 * bytes held never exceed what the caller reserved. `tooLarge` builds the caller's error from the
 * byte count received when the cap was crossed.
 */
export async function readBodyCapped(
  body: ReadableStream<Uint8Array> | null,
  capBytes: number,
  tooLarge: (receivedBytes: number) => Error
): Promise<ArrayBuffer> {
  if (!body) return new ArrayBuffer(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > capBytes) {
      chunks.length = 0;
      await reader.cancel('byte cap exceeded').catch(() => undefined);
      throw tooLarge(total);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}
