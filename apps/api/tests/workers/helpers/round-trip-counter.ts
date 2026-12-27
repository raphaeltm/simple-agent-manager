/**
 * Counts the remote round trips a piece of Worker/DO code makes: D1 statements and batches,
 * Durable Object RPCs, and outbound fetches. Each D1 `first/run/all/raw` or `batch` is one
 * round trip, each DO stub method call is one, and each `fetch` is one (rule 60).
 *
 * The counter wraps an `env` so the code under test runs unchanged; tests install it on a
 * Durable Object instance (`instance.env = counter.env`).
 *
 * A count alone cannot see concurrency, so every trip also waits `latencyMs` before it runs,
 * standing in for the network. `serialDepth` then measures how many latencies the critical
 * path actually waited, by grouping trips issued together into one wave.
 * Two trips that overlap cost one; two in sequence cost two.
 */
export type RoundTripKind = 'd1' | 'd1_batch' | 'do' | 'fetch';

export type RoundTrip = {
  kind: RoundTripKind;
  /** First line of the SQL, the DO method, or the fetch host + path. */
  detail: string;
  /** Off the critical path: work handed to `waitUntil` (telemetry). */
  background: boolean;
  startedAt: number;
  endedAt: number | null;
};

const D1_TERMINAL_METHODS = new Set(['first', 'run', 'all', 'raw']);

/** Telemetry writes the runner hands to `ctx.waitUntil`; they never delay a step. */
const BACKGROUND_SQL = [/INSERT INTO lifecycle_phase_timings/i];

function isBackground(text: string): boolean {
  return BACKGROUND_SQL.some((pattern) => pattern.test(text));
}

function summarizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim().slice(0, 140);
}

export class RoundTripCounter {
  readonly trips: RoundTrip[] = [];

  constructor(readonly latencyMs = 0) {}

  /** Record a trip and run it after the simulated latency. */
  track<T>(
    kind: RoundTripKind,
    detail: string,
    run: () => Promise<T> | T,
    fullText: string = detail
  ): Promise<T> {
    const background = isBackground(fullText);
    const trip: RoundTrip = { kind, detail, background, startedAt: Date.now(), endedAt: null };
    this.trips.push(trip);
    const wait =
      this.latencyMs > 0
        ? new Promise<void>((resolve) => setTimeout(resolve, this.latencyMs))
        : Promise.resolve();
    return wait.then(run).finally(() => {
      trip.endedAt = Date.now();
    });
  }

  /** Critical-path round trips recorded since `from`. */
  criticalSince(from: number): RoundTrip[] {
    return this.trips.slice(from).filter((trip) => !trip.background);
  }

  /**
   * Latencies the critical path waited for. Trips are grouped into waves: a trip that starts
   * within half a latency of the current wave's first trip was issued alongside it (the
   * concurrent work of one `Promise.all`), while a dependent trip cannot start until a full
   * latency has passed. Grouping by start offset rather than summing interval lengths keeps the
   * count stable when a loaded machine staggers the starts of concurrent trips by a few ms.
   */
  serialDepth(trips: RoundTrip[]): number {
    if (this.latencyMs <= 0) throw new Error('serialDepth needs a simulated latency');
    const starts = trips.map((trip) => trip.startedAt).sort((a, b) => a - b);
    let waves = 0;
    let waveStart = -Infinity;
    for (const start of starts) {
      if (start - waveStart >= this.latencyMs / 2) {
        waves += 1;
        waveStart = start;
      }
    }
    return waves;
  }

  wrapDatabase(db: D1Database): D1Database {
    const wrapStatement = (statement: D1PreparedStatement, sql: string): D1PreparedStatement =>
      new Proxy(statement, {
        get: (target, property) => {
          if (property === '__unwrapped') return target;
          if (property === '__sql') return sql;
          const value = Reflect.get(target, property, target);
          if (typeof value !== 'function') return value;
          if (property === 'bind') {
            return (...args: unknown[]) =>
              wrapStatement(
                (value as (...a: unknown[]) => D1PreparedStatement).apply(target, args),
                sql
              );
          }
          if (typeof property === 'string' && D1_TERMINAL_METHODS.has(property)) {
            return (...args: unknown[]) =>
              this.track(
                'd1',
                summarizeSql(sql),
                () => (value as (...a: unknown[]) => unknown).apply(target, args),
                sql
              );
          }
          return (value as (...a: unknown[]) => unknown).bind(target);
        },
      });
    return new Proxy(db, {
      get: (target, property) => {
        const value = Reflect.get(target, property, target);
        if (property === 'prepare') {
          return (sql: string) => wrapStatement(target.prepare(sql), sql);
        }
        if (property === 'batch') {
          return (statements: D1PreparedStatement[]) => {
            const inner = statements.map(
              (statement) =>
                statement as unknown as { __unwrapped?: D1PreparedStatement; __sql?: string }
            );
            const detail = `batch[${inner.map((s) => summarizeSql(s.__sql ?? '?')).join(' ; ')}]`;
            // A batch is background only when every statement in it is.
            const fullText = inner.every((s) => isBackground(s.__sql ?? ''))
              ? (inner[0]?.__sql ?? '')
              : detail;
            return this.track(
              'd1_batch',
              detail,
              () =>
                target.batch(
                  inner.map((s) => s.__unwrapped ?? (s as unknown as D1PreparedStatement))
                ),
              fullText
            );
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  wrapNamespace<T extends Rpc.DurableObjectBranded | undefined>(
    name: string,
    namespace: DurableObjectNamespace<T>
  ): DurableObjectNamespace<T> {
    return new Proxy(namespace, {
      get: (target, property) => {
        const value = Reflect.get(target, property, target);
        if (property === 'get' || property === 'getByName') {
          return (...args: unknown[]) => {
            const stub = Reflect.apply(value as (...a: unknown[]) => object, target, args);
            return new Proxy(stub, {
              get: (stubTarget, method) => {
                const member = Reflect.get(stubTarget, method);
                if (typeof member !== 'function' || typeof method !== 'string') return member;
                // RPC stub methods are proxies: `.apply` would be sent as an RPC call.
                return (...callArgs: unknown[]) =>
                  this.track('do', `${name}.${method}`, () =>
                    Reflect.apply(member as (...a: unknown[]) => unknown, stubTarget, callArgs)
                  );
              },
            });
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  /** A copy of `env` whose D1 and Durable Object bindings count their round trips. */
  wrapEnv<E extends object>(env: E): E {
    const wrapped: Record<string, unknown> = { ...(env as Record<string, unknown>) };
    for (const [key, value] of Object.entries(wrapped)) {
      if (!value || typeof value !== 'object') continue;
      if (key === 'DATABASE') {
        wrapped[key] = this.wrapDatabase(value as D1Database);
      } else if ('idFromName' in value && 'get' in value) {
        wrapped[key] = this.wrapNamespace(key, value as DurableObjectNamespace);
      }
    }
    return wrapped as E;
  }
}
