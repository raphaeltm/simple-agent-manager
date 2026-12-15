import { AppError } from '@simple-agent-manager/worker-core';
import type { HttpClient } from 'isomorphic-git';
import { Inflate } from 'pako';

import type { Env } from '../env';

export const DEFAULT_ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES = 4 * 1024 * 1024;
export const DEFAULT_ARTIFACTS_BROWSE_MAX_EXPANDED_BYTES = 8 * 1024 * 1024;
export const DEFAULT_ARTIFACTS_BROWSE_MAX_OBJECT_BYTES = 1024 * 1024;
export const DEFAULT_ARTIFACTS_BROWSE_MAX_OBJECTS = 10_000;
export const DEFAULT_ARTIFACTS_BROWSE_MAX_DIFF_BYTES = 128 * 1024;
export const DEFAULT_ARTIFACTS_BROWSE_MAX_DIFF_EDITS = 512;
export const DEFAULT_ARTIFACTS_BROWSE_MAX_CONCURRENT = 1;
export const DEFAULT_ARTIFACTS_BROWSE_TIMEOUT_MS = 15_000;

const defaults = {
  ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES: DEFAULT_ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES,
  ARTIFACTS_BROWSE_MAX_EXPANDED_BYTES: DEFAULT_ARTIFACTS_BROWSE_MAX_EXPANDED_BYTES,
  ARTIFACTS_BROWSE_MAX_OBJECT_BYTES: DEFAULT_ARTIFACTS_BROWSE_MAX_OBJECT_BYTES,
  ARTIFACTS_BROWSE_MAX_OBJECTS: DEFAULT_ARTIFACTS_BROWSE_MAX_OBJECTS,
  ARTIFACTS_BROWSE_MAX_DIFF_BYTES: DEFAULT_ARTIFACTS_BROWSE_MAX_DIFF_BYTES,
  ARTIFACTS_BROWSE_MAX_DIFF_EDITS: DEFAULT_ARTIFACTS_BROWSE_MAX_DIFF_EDITS,
  ARTIFACTS_BROWSE_MAX_CONCURRENT: DEFAULT_ARTIFACTS_BROWSE_MAX_CONCURRENT,
  ARTIFACTS_BROWSE_TIMEOUT_MS: DEFAULT_ARTIFACTS_BROWSE_TIMEOUT_MS,
};

export type ArtifactsBrowseSettings = Partial<Record<keyof typeof defaults, string>>;
let active = 0;

/** A lease covers download, indexing, traversal and diff; no unbounded waiting queue. */
export async function withArtifactsBudget<T>(
  env: Env,
  run: (budget: ArtifactsBudget) => Promise<T>
): Promise<T> {
  const budget = new ArtifactsBudget(env);
  if (active >= budget.limit('ARTIFACTS_BROWSE_MAX_CONCURRENT')) {
    budget.close();
    throw new AppError(
      429,
      'REPO_BROWSE_BUSY',
      'Repository browsing is busy. Please try again shortly.'
    );
  }
  active++;
  try {
    const result = await run(budget);
    budget.check();
    return result;
  } catch (error) {
    // isomorphic-git may wrap or swallow filesystem/HTTP errors. Preserve our safe refusal.
    throw budget.failure ?? error;
  } finally {
    budget.close();
    active--;
  }
}

export class ArtifactsBudget {
  private transferred = 0;
  private expanded = 0;
  private objects = 0;
  private diffBytes = 0;
  private visited = 0;
  private pathBytes = 0;
  private readonly deadline: number;
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  failure?: AppError;

  constructor(private readonly env: ArtifactsBrowseSettings) {
    this.deadline = Date.now() + this.limit('ARTIFACTS_BROWSE_TIMEOUT_MS');
    this.timer = setTimeout(() => {
      this.failure ??= new AppError(
        408,
        'REPO_BROWSE_TIMEOUT',
        'Repository browsing took too long. Open the repository in a workspace instead.'
      );
      this.controller.abort();
    }, this.limit('ARTIFACTS_BROWSE_TIMEOUT_MS'));
  }

  limit(key: keyof typeof defaults): number {
    const value = Number(this.env[key]);
    return Number.isSafeInteger(value) && value > 0 ? value : defaults[key];
  }

  close(): void {
    clearTimeout(this.timer);
    this.controller.abort();
  }

  refuse(): never {
    this.failure ??= new AppError(
      413,
      'REPO_BROWSE_TOO_LARGE',
      'This repository exceeds the safe browser size limit. Open it in a workspace to browse or compare files.'
    );
    this.controller.abort();
    throw this.failure;
  }

  check(): void {
    if (Date.now() >= this.deadline) {
      this.failure ??= new AppError(
        408,
        'REPO_BROWSE_TIMEOUT',
        'Repository browsing took too long. Open the repository in a workspace instead.'
      );
      this.controller.abort();
    }
    if (this.failure) throw this.failure;
  }

  /** Metadata RPCs cannot buffer packs. Time them out before allowing Git work to start. */
  async metadata<T>(pending: Promise<T>): Promise<T> {
    this.check();
    let rejectAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(this.failure);
      this.controller.signal.addEventListener('abort', rejectAbort, { once: true });
    });
    try {
      const value = await Promise.race([pending, aborted]);
      this.check();
      return value;
    } finally {
      if (rejectAbort) this.controller.signal.removeEventListener('abort', rejectAbort);
    }
  }

  remainingMs(): number {
    this.check();
    return Math.max(1, this.deadline - Date.now());
  }

  visit(path: string): void {
    this.check();
    this.visited++;
    // UTF-16 storage is at most two bytes per code unit. A tree DAG can produce
    // exponentially many paths even when its pack contains only a few objects.
    this.pathBytes += path.length * 2;
    if (
      this.visited > this.limit('ARTIFACTS_BROWSE_MAX_OBJECTS') ||
      this.pathBytes > this.limit('ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES')
    )
      this.refuse();
  }

  chargeDiff(bytes: number): void {
    this.check();
    this.diffBytes += bytes;
    if (this.diffBytes > this.limit('ARTIFACTS_BROWSE_MAX_DIFF_BYTES')) this.refuse();
  }

  /** Check bytes BEFORE isomorphic-git buffers the HTTP body or indexes/inflates any object. */
  http(client: HttpClient): HttpClient {
    return {
      request: async (request) => {
        this.check();
        const response = await client.request({ ...request, signal: this.controller.signal });
        // Preallocate only the remaining operation allowance. Arbitrarily small network
        // chunks cannot create an unbounded array of JS wrapper objects.
        const buffer = new Uint8Array(
          this.limit('ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES') - this.transferred
        );
        let size = 0;
        for await (const chunk of response.body ?? []) {
          this.check();
          this.transferred += chunk.byteLength;
          if (this.transferred > this.limit('ARTIFACTS_BROWSE_MAX_TRANSFER_BYTES')) this.refuse();
          buffer.set(chunk, size);
          size += chunk.byteLength;
        }
        const body = buffer.subarray(0, size);
        if (request.method === 'POST' && response.statusCode === 200) this.inspectUpload(body);
        return {
          ...response,
          body: (async function* () {
            yield await Promise.resolve(body);
          })(),
        };
      },
    };
  }

  /** Strip Git pkt-line/sideband framing. No contents or remote addresses enter diagnostics. */
  private inspectUpload(body: Uint8Array): void {
    const pack = new Uint8Array(body.length);
    let size = 0;
    let offset = 0;
    while (offset < body.length) {
      // A server without sideband sends the pack directly after its negotiation packets.
      if (
        body[offset] === 80 &&
        body[offset + 1] === 65 &&
        body[offset + 2] === 67 &&
        body[offset + 3] === 75
      ) {
        pack.set(body.subarray(offset), size);
        size += body.length - offset;
        break;
      }
      const length = Number.parseInt(
        new TextDecoder().decode(body.subarray(offset, offset + 4)),
        16
      );
      if (!Number.isFinite(length) || (length > 0 && length < 4) || offset + length > body.length)
        this.refuse();
      if (length === 0) {
        offset += 4;
        continue;
      }
      if (body[offset + 4] === 1) {
        const part = body.subarray(offset + 5, offset + length);
        pack.set(part, size);
        size += part.length;
      }
      offset += length;
    }
    if (!size) return; // negotiation/error response: the Git client handles it
    this.inspectPack(pack.subarray(0, size));
  }

  private inspectPack(pack: Uint8Array): void {
    const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
    if (pack.length < 32 || view.getUint32(0) !== 0x5041434b || view.getUint32(4) !== 2)
      this.refuse();
    const count = view.getUint32(8);
    this.objects += count;
    if (this.objects > this.limit('ARTIFACTS_BROWSE_MAX_OBJECTS')) this.refuse();
    let cursor = 12;
    const byte = () => {
      if (cursor >= pack.length - 20) this.refuse();
      return pack[cursor++] ?? this.refuse();
    };
    for (let i = 0; i < count; i++) {
      this.check();
      const { type, length } = this.objectHeader(byte);
      this.expanded += length;
      if (this.expanded > this.limit('ARTIFACTS_BROWSE_MAX_EXPANDED_BYTES')) this.refuse();
      const { consumed, prefix } = this.inflateObject(
        pack.subarray(cursor),
        length,
        type === 6 || type === 7
      );
      cursor += consumed;
      if (type === 6 || type === 7) this.expanded += this.deltaResultSize(prefix);
      if (this.expanded > this.limit('ARTIFACTS_BROWSE_MAX_EXPANDED_BYTES')) this.refuse();
    }
    if (cursor !== pack.length - 20) this.refuse();
  }

  private objectHeader(byte: () => number): { type: number; length: number } {
    let b = byte();
    const type = (b >> 4) & 7;
    let length = b & 15;
    let multiplier = 16;
    while (b & 128) {
      b = byte();
      length += (b & 127) * multiplier;
      multiplier *= 128;
      if (!Number.isSafeInteger(length) || length > this.limit('ARTIFACTS_BROWSE_MAX_OBJECT_BYTES'))
        this.refuse();
    }
    if (length > this.limit('ARTIFACTS_BROWSE_MAX_OBJECT_BYTES')) this.refuse();
    if (type === 6) {
      while (byte() & 128) {
        /* delta base offset */
      }
    } else if (type === 7) {
      for (let j = 0; j < 20; j++) byte();
    } else if (type < 1 || type > 4) this.refuse();
    return { type, length };
  }

  private inflateObject(
    input: Uint8Array,
    length: number,
    delta: boolean
  ): { consumed: number; prefix: number[] } {
    // Discard output chunks instead of allocating Pako's concatenated result. Its types
    // omit consumed-input/end state, which locates the next zlib member in a Git pack.
    const inflater = new Inflate() as Inflate & { ended: boolean; strm: { next_in: number } };
    let inflated = 0;
    const prefix: number[] = [];
    inflater.onData = (chunk) => {
      if (typeof chunk === 'string' || chunk instanceof ArrayBuffer) this.refuse();
      inflated += chunk.length;
      if (inflated > length) this.refuse();
      if (delta) {
        for (const value of chunk) {
          if (prefix.length === 16) break;
          prefix.push(value);
        }
      }
    };
    inflater.push(input, true);
    if (inflater.err || inflated !== length || !inflater.ended) this.refuse();
    return { consumed: inflater.strm.next_in, prefix };
  }

  private deltaResultSize(prefix: number[]): number {
    let at = 0;
    const varint = () => {
      let result = 0,
        factor = 1,
        n: number;
      do {
        n = prefix[at++] ?? this.refuse();
        result += (n & 127) * factor;
        factor *= 128;
        if (
          !Number.isSafeInteger(result) ||
          result > this.limit('ARTIFACTS_BROWSE_MAX_OBJECT_BYTES')
        )
          this.refuse();
      } while (n & 128);
      return result;
    };
    // Base and RESULT sizes precede the instructions. Both are bounded even when
    // the program is tiny. Instruction bytes are charged separately before inflate.
    varint();
    return varint();
  }
}
