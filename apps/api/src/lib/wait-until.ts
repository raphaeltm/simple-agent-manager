import { log } from './logger';

export type WaitUntilFn = (promise: Promise<unknown>) => void;

/**
 * The request's `waitUntil`, or — when the context has no execution context (unit-test Hono
 * apps) — a fallback that still attaches the promise so its work drains and a rejection is
 * logged instead of becoming an unhandled rejection.
 */
export function resolveWaitUntil(
  c: { executionCtx: { waitUntil(promise: Promise<unknown>): void } },
  fallbackLogEvent = 'wait_until.unavailable_background_failed'
): WaitUntilFn {
  try {
    const executionCtx = c.executionCtx;
    if (typeof executionCtx?.waitUntil === 'function') {
      return (promise) => executionCtx.waitUntil(promise);
    }
  } catch {
    // Unit-test Hono contexts may not expose executionCtx.
  }
  return (promise) => {
    void promise.catch((err) => {
      log.warn(fallbackLogEvent, {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };
}

/**
 * Await work a request started and should finish even when its caller goes away. A Worker may
 * cancel a request's pending work once the client disconnects; work handed to `waitUntil` may
 * go on for a limited time after that (30 seconds on Cloudflare), which covers the rest of a
 * send. The caller still gets the result, or the error, of the work itself.
 */
export function finishIfClientLeaves<T>(
  c: { executionCtx: { waitUntil(promise: Promise<unknown>): void } },
  work: Promise<T>
): Promise<T> {
  resolveWaitUntil(c)(
    work.then(
      () => undefined,
      () => undefined
    )
  );
  return work;
}
