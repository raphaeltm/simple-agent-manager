/**
 * An isomorphic-git HTTP client over an injected fetch. `isomorphic-git/http/web` always uses the
 * global fetch; SAM-hosted repositories are browsed in-process (`artifactsRemoteFetch`), so the
 * browser needs a client that takes the fetch as a parameter. Same request/response contract as
 * `isomorphic-git/http/web`.
 */
import type { HttpClient } from 'isomorphic-git';

async function collect(body: AsyncIterableIterator<Uint8Array> | undefined): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of body) {
    parts.push(part);
    size += part.byteLength;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function* streamChunks(
  stream: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal
): AsyncGenerator<Uint8Array> {
  if (!stream) return;
  const reader = stream.getReader();
  let finished = false;
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      if (value) yield value;
    }
  } finally {
    // A consumer that stops early (isomorphic-git abandons the iterator when pack parsing
    // throws) must cancel the response, or its producer, such as a hosted repository's
    // upload slot, stays held until the stream is garbage collected.
    if (!finished) await reader.cancel().catch(() => undefined);
    signal?.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

/** Stop waiting for headers even when an injected in-process fetch ignores AbortSignal.
 * A late response is cancelled before any bytes can enter the Git client. */
async function fetchResponse(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit
): Promise<Response> {
  const signal = init.signal;
  if (!signal) return fetchImpl(url, init);
  const abortError = () => new DOMException('Repository request aborted', 'AbortError');
  if (signal.aborted) throw abortError();
  let rejectAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(abortError());
    signal.addEventListener('abort', rejectAbort, { once: true });
  });
  const pending = fetchImpl(url, init).then((response) => {
    if (signal.aborted) {
      void response.body?.cancel().catch(() => undefined);
      throw abortError();
    }
    return response;
  });
  try {
    return await Promise.race([pending, aborted]);
  } finally {
    if (rejectAbort) signal.removeEventListener('abort', rejectAbort);
  }
}

export function createFetchHttpClient(fetchImpl: typeof fetch): HttpClient {
  return {
    async request({ url, method = 'GET', headers = {}, body, signal }) {
      const payload = body ? await collect(body) : undefined;
      const res = await fetchResponse(fetchImpl, url, { method, headers, body: payload, signal });
      const responseHeaders: Record<string, string> = {};
      res.headers.forEach((value, key) => {
        responseHeaders[key] = value;
      });
      return {
        url: res.url || url,
        method,
        statusCode: res.status,
        statusMessage: res.statusText,
        body: streamChunks(res.body, signal),
        headers: responseHeaders,
      };
    },
  };
}
