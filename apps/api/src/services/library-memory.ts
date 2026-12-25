import { log } from '../lib/logger';
import { releaseArrayBuffer } from '../lib/release-array-buffer';
import { errors } from '../middleware/error';
import { LIBRARY_MULTIPART_DEFAULTS } from './admin-settings-library-definitions';

/**
 * Per-isolate budget for file-sized Library buffers, in file bytes. One maximum-size
 * file uses all of it, which is the peak the memory invariant was measured at
 * (plaintext + ciphertext for a 50 MiB file). Smaller transfers share it, so the
 * several small uploads or previews a page issues together do not refuse each other.
 */
export const LIBRARY_MEMORY_BUDGET_BYTES = LIBRARY_MULTIPART_DEFAULTS.fileMaxBytes;
/**
 * Fixed bytes added to every reservation. An upload holds two 64 KiB buffers (BYOB read and
 * parser pending) beyond its file bytes, and every request carries its own objects. With this
 * overhead each transfer peaks at no more than twice its reservation, so the sum of concurrent
 * peaks stays within twice the budget: the same bound as one maximum-size transfer.
 */
export const LIBRARY_MEMORY_TRANSFER_OVERHEAD_BYTES = 256 * 1024;

/**
 * Backstop for a reservation whose holder never states its own budget. Every reservation is
 * released by code running inside the request that took it (a `finally`, a stream `cancel`, a
 * timer); a request that is canceled or never settles cannot run that code, and without a
 * backstop the bytes stay reserved until the isolate is recycled (2026-12-09: ~45 minutes of
 * refused MCP uploads). It is also the floor of every hold budget (`libraryMemoryHoldBudget`):
 * expiry trades a bounded outage for a possible over-admission if the holder was in fact still
 * live, and a legitimate transfer outliving ten minutes is far outside every phase deadline.
 */
export const DEFAULT_LIBRARY_MEMORY_MAX_HOLD_MS = 10 * 60_000;

/** Who is holding memory, for refusal messages and logs. Never user data. */
export type LibraryMemoryHolder =
  | 'library download'
  | 'library preview'
  | 'interactive preview'
  | 'browser upload'
  | 'MCP upload'
  | 'MCP replace'
  | 'MCP download'
  | 'debug package'
  | 'saved files recovery'
  | 'unspecified';

export interface LibraryMemoryOptions {
  holder?: LibraryMemoryHolder;
  /**
   * Longest this holder can legitimately keep the reservation. Past it the reservation is
   * presumed stranded and stops counting. Derive it from the holder's own configured timeouts
   * with `libraryMemoryHoldBudget`, so raising a timeout raises the budget with it.
   */
  maxHoldMs?: number;
}

interface Reservation {
  bytes: number;
  holder: LibraryMemoryHolder;
  acquiredAt: number;
  maxHoldMs: number;
}

const reservations = new Map<number, Reservation>();
let nextReservationId = 1;

/**
 * Hold budget for a holder bounded by the given phase timeouts: twice their sum, and never less
 * than the default backstop. The factor leaves room for the unbounded-but-short work between
 * phases (decrypt, encrypt, an R2 put); the floor keeps expiry for presumed-stranded holders
 * well beyond any legitimate transfer (50 MiB in 10 minutes needs only ~85 KiB/s), because
 * expiring a holder that is in fact still live over-admits its memory. Invalid input falls back
 * to the default.
 */
export function libraryMemoryHoldBudget(...phaseTimeoutsMs: number[]): number {
  const total = phaseTimeoutsMs.reduce((sum, ms) => sum + ms, 0);
  if (
    phaseTimeoutsMs.length === 0 ||
    phaseTimeoutsMs.some((ms) => !Number.isSafeInteger(ms) || ms <= 0) ||
    !Number.isSafeInteger(total * 2)
  ) {
    return DEFAULT_LIBRARY_MEMORY_MAX_HOLD_MS;
  }
  return Math.max(DEFAULT_LIBRARY_MEMORY_MAX_HOLD_MS, total * 2);
}

/** Bytes to reserve for a transfer of `size` bytes; unknown or invalid sizes take the whole budget. */
export function libraryMemoryReservation(size?: number): number {
  if (size === undefined || !Number.isSafeInteger(size) || size < 0) {
    return LIBRARY_MEMORY_BUDGET_BYTES;
  }
  return Math.min(LIBRARY_MEMORY_BUDGET_BYTES, size + LIBRARY_MEMORY_TRANSFER_OVERHEAD_BYTES);
}

/**
 * The byte length a response body will decode to, when its headers prove it: a decimal
 * `Content-Length` on an unencoded body. An encoded body's length counts encoded bytes, not
 * what a reader receives, so it proves nothing. Callers reserve this and must cap the read at it.
 */
export function declaredBodyBytes(headers: Headers): number | undefined {
  const header = headers.get('Content-Length');
  if (header === null || !/^\d+$/.test(header)) return undefined;
  const encoding = headers.get('Content-Encoding')?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') return undefined;
  const bytes = Number(header);
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

/** Drop reservations older than their hold budget. Runs lazily on every acquire. */
function expireStrandedReservations(now: number): void {
  for (const [id, reservation] of reservations) {
    const ageMs = now - reservation.acquiredAt;
    if (ageMs < reservation.maxHoldMs) continue;
    reservations.delete(id);
    log.warn('library_memory.reservation_expired', {
      holder: reservation.holder,
      bytes: reservation.bytes,
      ageMs,
      maxHoldMs: reservation.maxHoldMs,
      action: 'released_by_backstop',
    });
  }
}

function reservedBytes(): number {
  let total = 0;
  for (const reservation of reservations.values()) total += reservation.bytes;
  return total;
}

function mebibytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 1024 * 1024 ? 2 : 1)} MiB`;
}

function refuse(amount: number, holder: LibraryMemoryHolder, now: number): never {
  const holders = [...reservations.values()]
    .map((r) => ({ holder: r.holder, bytes: r.bytes, ageMs: Math.max(0, now - r.acquiredAt) }))
    .sort((a, b) => b.ageMs - a.ageMs);
  const reserved = reservedBytes();
  log.warn('library_memory.refused', {
    holder,
    requestedBytes: amount,
    reservedBytes: reserved,
    budgetBytes: LIBRARY_MEMORY_BUDGET_BYTES,
    holders,
    action: 'rejected_429',
  });
  const oldest = holders[0];
  const oldestText = oldest
    ? `; oldest: ${oldest.holder}, ${Math.round(oldest.ageMs / 1000)}s`
    : '';
  throw errors.tooManyRequests(
    `Library transfer capacity on this API server is in use by ${holders.length} other ` +
      `transfer(s) in progress (${mebibytes(reserved)} of ${mebibytes(LIBRARY_MEMORY_BUDGET_BYTES)} ` +
      `reserved${oldestText}). This transfer needs ${mebibytes(amount)}. Please retry shortly.`
  );
}

/**
 * Reserve Library memory for one materializing operation; rejected callers never queue
 * buffers. `size` must bound the bytes the caller will hold (a declared request length
 * enforced while streaming, or stored file metadata); omit it when the size is unknown.
 */
export function acquireLibraryMemory(
  size?: number,
  options: LibraryMemoryOptions = {}
): () => void {
  const now = Date.now();
  const amount = libraryMemoryReservation(size);
  const holder = options.holder ?? 'unspecified';
  expireStrandedReservations(now);
  if (reservedBytes() + amount > LIBRARY_MEMORY_BUDGET_BYTES) refuse(amount, holder, now);
  const maxHoldMs =
    options.maxHoldMs !== undefined &&
    Number.isSafeInteger(options.maxHoldMs) &&
    options.maxHoldMs > 0
      ? options.maxHoldMs
      : DEFAULT_LIBRARY_MEMORY_MAX_HOLD_MS;
  const id = nextReservationId++;
  reservations.set(id, { bytes: amount, holder, acquiredAt: now, maxHoldMs });
  // Idempotent, and a no-op once the backstop has already dropped this reservation.
  return () => {
    reservations.delete(id);
  };
}

/** The callback must await every consumer of its owned file buffers before returning. */
export async function withLibraryMemory<T>(
  operation: () => Promise<T>,
  size?: number,
  options?: LibraryMemoryOptions
): Promise<T> {
  const release = acquireLibraryMemory(size, options);
  try {
    return await operation();
  } finally {
    release();
  }
}

interface DownloadOwner<T> {
  value: T;
  dispose: () => void;
  stream: (start?: number, endExclusive?: number) => ReadableStream<Uint8Array>;
  consume: <R>(operation: (value: T) => Promise<R>) => Promise<R>;
}

/**
 * Load owns the permit even after its caller times out: crypto/R2 may still be live.
 * After success, ownership follows plaintext through response consumption or disposal.
 * The existing download timeout bounds each phase; at 50 MiB / 60s, egress needs 854 KiB/s.
 */
export async function loadLibraryDownload<T extends { data: ArrayBuffer }>(
  load: () => Promise<T>,
  timeoutMs: number,
  size?: number,
  options: LibraryMemoryOptions = {}
): Promise<DownloadOwner<T>> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw errors.internal('Library download timeout is unavailable');
  }
  // Default budget: the load phase plus the egress phase, each bounded by `timeoutMs`.
  const release = acquireLibraryMemory(size, {
    holder: options.holder ?? 'library download',
    maxHoldMs: options.maxHoldMs ?? libraryMemoryHoldBudget(timeoutMs, timeoutMs),
  });
  const value = await new Promise<T>((resolve, reject) => {
    let expired = false;
    const timeout = setTimeout(() => {
      expired = true;
      reject(errors.internal('Library download timed out'));
    }, timeoutMs);
    void Promise.resolve()
      .then(load)
      .then(
        (result) => {
          clearTimeout(timeout);
          if (expired) {
            try {
              releaseArrayBuffer(result.data);
            } finally {
              release();
            }
          } else {
            resolve(result);
          }
        },
        (error: unknown) => {
          clearTimeout(timeout);
          release();
          if (!expired) reject(error);
        }
      );
  });

  let disposed = false;
  let streamStarted = false;
  let consuming = false;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let disposalError: Error | undefined;
  const finish = (error?: Error) => {
    // A callback can hold copies or an in-flight transfer that a timer cannot revoke.
    if (disposed || consuming) return;
    disposed = true;
    disposalError = error;
    clearTimeout(egressTimeout);
    if (controller) {
      controller.error(error ?? errors.internal('Library download disposed'));
      controller = undefined;
    }
    try {
      releaseArrayBuffer(value.data);
    } finally {
      release();
    }
  };
  const egressTimeout = setTimeout(
    () => finish(errors.internal('Library download timed out')),
    timeoutMs
  );
  return {
    value,
    dispose: () => finish(errors.internal('Library download disposed')),
    consume: async <R>(operation: (loaded: T) => Promise<R>): Promise<R> => {
      if (disposed) throw disposalError ?? errors.internal('Library download disposed');
      if (streamStarted || consuming)
        throw errors.internal('Library download consumer already created');
      consuming = true;
      clearTimeout(egressTimeout);
      try {
        return await operation(value);
      } finally {
        consuming = false;
        finish();
      }
    },
    stream: (start = 0, endExclusive = value.data.byteLength) => {
      if (disposed) throw disposalError ?? errors.internal('Library download disposed');
      if (streamStarted || consuming)
        throw errors.internal('Library download stream already created');
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(endExclusive) ||
        start < 0 ||
        endExclusive < start ||
        endExclusive > value.data.byteLength
      ) {
        throw errors.badRequest('Invalid Library download range');
      }
      streamStarted = true;
      let offset = start;
      return new ReadableStream<Uint8Array>(
        {
          start(active) {
            controller = active;
          },
          pull(active) {
            if (disposed) return;
            if (offset < endExclusive) {
              const end = Math.min(offset + 64 * 1024, endExclusive);
              // Copy only this egress chunk: queued views must never pin the full file.
              active.enqueue(new Uint8Array(value.data.slice(offset, end)));
              offset = end;
            }
            if (offset === endExclusive) {
              active.close();
              controller = undefined;
              finish();
            }
          },
          cancel() {
            controller = undefined;
            finish();
          },
        },
        { highWaterMark: 0 }
      );
    },
  };
}
