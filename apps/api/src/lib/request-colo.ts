/**
 * The Cloudflare colo (three-letter airport code) of the Worker request being handled, for
 * diagnostics only.
 *
 * `request.cf.colo` exists only in the fetch handler, while the code that wants it (for example
 * `startTaskRunnerDO`, which records where a TaskRunner was created from) sits many calls below
 * it and is also reached from Durable Objects and cron, where there is no request. An
 * AsyncLocalStorage set once at the fetch entry carries it without threading a parameter through
 * every caller. Outside a Worker request it is `null`.
 *
 * Never use it for authorization or routing: it is a hint about where the runtime ran.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const requestColo = new AsyncLocalStorage<string | null>();

/** Run `fn` with the colo of `request` available to {@link currentRequestColo}. */
export function runWithRequestColo<T>(request: Request, fn: () => T): T {
  const cf = (request as Request & { cf?: { colo?: unknown } }).cf;
  const colo = typeof cf?.colo === 'string' && cf.colo.length > 0 ? cf.colo : null;
  return requestColo.run(colo, fn);
}

/** The colo of the Worker request this code runs under, or `null` outside one. */
export function currentRequestColo(): string | null {
  return requestColo.getStore() ?? null;
}
