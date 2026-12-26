/** Read-only deployment gate. Never log configurations: they may contain launch secrets. */
export const DEFAULT_CONTAINER_ROLLOUT_TIMEOUT_MS = 1_200_000;
export const DEFAULT_CONTAINER_ROLLOUT_POLL_INTERVAL_MS = 10_000;
/** Pre-deploy snapshot retries back off: 5 s, 10 s, 20 s, 40 s, then every 60 s. */
export const DEFAULT_CONTAINER_SNAPSHOT_RETRY_INITIAL_MS = 5_000;
export const DEFAULT_CONTAINER_SNAPSHOT_RETRY_MAX_MS = 60_000;
const CLOUDFLARE_API_BASE_URL = 'https://api.cloudflare.com/client/v4';
interface Application {
  id: string;
  name: string;
  version: number;
  /** Image it runs or, during a rollout, still ran before it. Absent when the API names none. */
  image?: string;
}
export interface Rollout {
  id: string;
  status: string;
  target_version: number;
  /** Image it rolls out. Absent when the API names none. */
  targetImage?: string;
  steps: { status: string; step_size: { percentage: number } }[];
}
export interface Snapshot {
  name: string;
  applicationId: string | null;
  version: number | null;
  rollouts: { id: string; target_version: number }[];
}
export interface RolloutApi {
  /**
   * The account's container applications with one of these names. The account can hold
   * applications this deployment does not own (another installation's, or an installer service's
   * builder, whose record has no version), so only the named ones are validated and returned.
   */
  applications(names: readonly string[]): Promise<Application[]>;
  rollouts(id: string): Promise<Rollout[]>;
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Unreadable container API record');
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value)
    throw new Error('Unreadable container API identifier/status');
  return value;
}
function version(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new Error('Unreadable container API version');
  return value as number;
}
/** Only the image leaves a configuration: the rest may contain launch secrets. */
function imageOf(configuration: unknown): string | undefined {
  const image =
    configuration && typeof configuration === 'object'
      ? (configuration as Record<string, unknown>).image
      : undefined;
  return typeof image === 'string' && image ? image : undefined;
}
export function parseSnapshot(value: unknown): Snapshot[] {
  if (!Array.isArray(value) || !value.length) throw new Error('Unreadable container snapshot');
  return value.map((value) => {
    const s = record(value);
    return {
      name: text(s.name),
      applicationId: s.applicationId === null ? null : text(s.applicationId),
      version: s.version === null ? null : version(s.version),
      rollouts: parseIdentities(s.rollouts),
    };
  });
}
function parseIdentities(value: unknown): Snapshot['rollouts'] {
  if (!Array.isArray(value)) throw new Error('Unreadable container rollout identities');
  const identities = value.map((value) => {
    const r = record(value);
    return { id: text(r.id), target_version: version(r.target_version) };
  });
  if (new Set(identities.map((r) => r.id)).size !== identities.length)
    throw new Error('Duplicate container rollout identities');
  return identities;
}
export function readRolloutTiming(env: NodeJS.ProcessEnv) {
  function positive(name: string, fallback: number) {
    const raw = env[name];
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error(`${name} must be a positive integer`);
    return value;
  }
  return {
    timeoutMs: positive('CONTAINER_ROLLOUT_TIMEOUT_MS', DEFAULT_CONTAINER_ROLLOUT_TIMEOUT_MS),
    pollIntervalMs: positive(
      'CONTAINER_ROLLOUT_POLL_INTERVAL_MS',
      DEFAULT_CONTAINER_ROLLOUT_POLL_INTERVAL_MS
    ),
    retryInitialMs: positive(
      'CONTAINER_SNAPSHOT_RETRY_INITIAL_MS',
      DEFAULT_CONTAINER_SNAPSHOT_RETRY_INITIAL_MS
    ),
    retryMaxMs: positive(
      'CONTAINER_SNAPSHOT_RETRY_MAX_MS',
      DEFAULT_CONTAINER_SNAPSHOT_RETRY_MAX_MS
    ),
  };
}
/** Only transport/HTTP availability failures may be retried by the wait gate. */
class TransientRolloutReadError extends Error {}

export function createRolloutApi(
  account: string,
  token: string,
  signal: AbortSignal,
  fetcher = fetch,
  baseUrl = CLOUDFLARE_API_BASE_URL
): RolloutApi {
  async function request(path: string): Promise<unknown[]> {
    let response: Response;
    try {
      response = await fetcher(
        `${baseUrl}/accounts/${encodeURIComponent(account)}/containers/applications${path}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal,
        }
      );
    } catch {
      throw new TransientRolloutReadError('Container rollout API request failed');
    }
    if (!response.ok) {
      const message = `Container rollout API HTTP ${response.status}`;
      if (response.status === 429 || (response.status >= 500 && response.status < 600))
        throw new TransientRolloutReadError(message);
      throw new Error(message);
    }
    let body: string;
    try {
      body = await response.text();
    } catch {
      throw new TransientRolloutReadError('Container rollout API response read failed');
    }
    let payload: Record<string, unknown>;
    try {
      payload = record(JSON.parse(body) as unknown);
    } catch {
      throw new Error('Unreadable container rollout API response');
    }
    if (payload.success !== true || !Array.isArray(payload.result))
      throw new Error('Unreadable container rollout API result');
    if (payload.result_info) {
      const info = record(payload.result_info);
      if (
        (typeof info.total_count === 'number' && info.total_count > payload.result.length) ||
        (typeof info.total_pages === 'number' &&
          typeof info.page === 'number' &&
          info.page < info.total_pages)
      )
        throw new Error('Incomplete container rollout API page');
    }
    return payload.result;
  }
  return {
    async applications(names) {
      // Asking about nothing would return nothing and read as "not created yet".
      if (!names.length) throw new Error('No container application named');
      const wanted = new Set(names);
      // Every record must be readable enough to tell whose it is. Beyond that, a record this
      // deployment did not ask about is not its to judge; a named one still fails closed.
      const found = (await request(''))
        .map((value) => record(value))
        .filter((a) => wanted.has(text(a.name)))
        .map((a) => {
          const image = imageOf(a.configuration);
          return {
            id: text(a.id),
            name: text(a.name),
            version: version(a.version),
            ...(image ? { image } : {}),
          };
        });
      if (new Set(found.map((a) => a.name)).size !== found.length)
        throw new Error('Duplicate container application name');
      return found;
    },
    async rollouts(id) {
      return (await request(`/${encodeURIComponent(id)}/rollouts`)).map((value) => {
        const r = record(value);
        if (!Array.isArray(r.steps) || !r.steps.length)
          throw new Error('Unreadable container rollout steps');
        const targetImage = imageOf(r.target_configuration);
        return {
          id: text(r.id),
          status: text(r.status),
          target_version: version(r.target_version),
          ...(targetImage ? { targetImage } : {}),
          steps: r.steps.map((value) => {
            const step = record(value);
            const percentage = version(record(step.step_size).percentage);
            if (percentage > 100) throw new Error('Unreadable container rollout percentage');
            return { status: text(step.status), step_size: { percentage } };
          }),
        };
      });
    },
  };
}
function latest(rollouts: Rollout[]): Rollout | undefined {
  return [...rollouts].sort((a, b) => b.target_version - a.target_version)[0];
}
async function readSnapshot(api: RolloutApi, names: string[]): Promise<Snapshot[]> {
  const applications = await api.applications(names);
  return Promise.all(
    names.map(async (name) => {
      const app = applications.find((a) => a.name === name);
      return {
        name,
        applicationId: app?.id ?? null,
        version: app?.version ?? null,
        rollouts: app ? parseIdentities(await api.rollouts(app.id)) : [],
      };
    })
  );
}
/**
 * The pre-deploy baseline. It runs before the Worker is published, so a re-read only takes the
 * baseline a little later in the same unchanged state. A transient read (transport, 429, 5xx) is
 * retried with exponential backoff (`retryInitialMs`, doubling, capped at `retryMaxMs`) for up to
 * the rollout timeout, a budget of its own separate from the wait gate's: one Cloudflare 500 here
 * stopped a production update on 2026-12-24 after the web app was already live. With the defaults
 * that is at most about 24 reads in 20 minutes. Anything else (401/403, unreadable or duplicate
 * records) still fails at once. No read starts at or past the deadline, where the API's abort
 * signal has usually fired and would replace the real status with a transport error.
 */
export async function snapshotApplications(
  api: RolloutApi,
  names: string[],
  options: {
    timeoutMs: number;
    retryInitialMs: number;
    retryMaxMs: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string) => void;
  }
): Promise<Snapshot[]> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? console.log;
  const deadline = now() + options.timeoutMs;
  let delay = Math.min(options.retryInitialMs, options.retryMaxMs);
  for (;;) {
    try {
      return await readSnapshot(api, names);
    } catch (error) {
      if (!(error instanceof TransientRolloutReadError)) throw error;
      const timedOut = () =>
        new Error(
          `Container snapshot timed out after ${options.timeoutMs}ms; last read error ${error.message}`
        );
      if (now() >= deadline) throw timedOut();
      log(`Container snapshot read failed; retry in ${delay}ms: ${error.message}`);
      await sleep(Math.min(delay, deadline - now()));
      if (now() >= deadline) throw timedOut();
      delay = Math.min(delay * 2, options.retryMaxMs);
    }
  }
}
interface Target {
  applicationId: string;
  rolloutId: string | null;
  version: number;
}
function validateHistory(prior: Snapshot, rollouts: Rollout[], newRollouts: Rollout[]) {
  parseIdentities(rollouts);
  if (newRollouts.length > 1) throw new Error('Ambiguous/superseding container rollouts');
  if (!newRollouts.length && prior.rollouts.length && !rollouts.length)
    throw new Error('Prior container rollout history disappeared');
  const changed = rollouts.some((r) =>
    prior.rollouts.some((p) => p.id === r.id && p.target_version !== r.target_version)
  );
  if (changed) throw new Error('Container rollout target version changed');
}
function pinTarget(
  prior: Snapshot,
  app: Application,
  rollouts: Rollout[],
  newRollouts: Rollout[],
  previous?: Target
): Target {
  const candidate = newRollouts[0] ?? latest(rollouts);
  const target = {
    applicationId: app.id,
    rolloutId: candidate?.id ?? null,
    version: candidate?.target_version ?? app.version,
  };
  if (previous) {
    if (
      target.applicationId !== previous.applicationId ||
      target.rolloutId !== previous.rolloutId ||
      target.version !== previous.version
    )
      throw new Error('Target container rollout was superseded');
    return previous;
  }
  if (newRollouts.length && candidate) {
    const baseline = Math.max(prior.version ?? -1, ...prior.rollouts.map((r) => r.target_version));
    if (candidate.target_version <= baseline) throw new Error('New rollout target did not advance');
  }
  return target;
}
function rolloutCompleted(rollout: Rollout): boolean {
  if (['failed', 'cancelled', 'canceled'].includes(rollout.status))
    throw new Error('Container rollout failed');
  if (!['pending', 'progressing', 'completed'].includes(rollout.status))
    throw new Error('Unreadable container rollout status');
  const done =
    rollout.status === 'completed' &&
    rollout.steps.every((s) => s.status === 'completed') &&
    rollout.steps.at(-1)?.step_size.percentage === 100;
  if (rollout.status === 'completed' && !done)
    throw new Error('Completed rollout has unreadable/non-100% steps');
  return done;
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unreadable API state';
}
export async function waitForContainerRollouts(
  api: RolloutApi,
  before: Snapshot[],
  options: {
    timeoutMs: number;
    pollIntervalMs: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string) => void;
  }
): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? console.log;
  const deadline = now() + options.timeoutMs;
  const targets = new Map<string, Target>();
  const statuses = new Map<string, string>();
  const lastStatus = () => [...statuses.values()].join('; ') || 'not read';
  let lastReadError: string | undefined;
  function retryRead(error: unknown, status: string): boolean {
    if (!(error instanceof TransientRolloutReadError)) return false;
    lastReadError = `(${status}): ${error.message}`;
    log(`Container rollout read failed; retry at next poll ${lastReadError}`);
    return true;
  }
  async function nextPoll(): Promise<void> {
    await sleep(Math.min(options.pollIntervalMs, Math.max(0, deadline - now())));
    return poll();
  }

  async function checkApplication(prior: Snapshot, applications: Application[]): Promise<boolean> {
    let status = statuses.get(prior.name) ?? `application=${prior.applicationId ?? prior.name}`;
    try {
      const app = applications.find((a) => a.name === prior.name);
      if (!app || (prior.applicationId && prior.applicationId !== app.id))
        throw new Error(`Missing/replaced application ${prior.name}`);
      const rollouts = await api.rollouts(app.id);
      const newRollouts = rollouts.filter((r) => !prior.rollouts.some((p) => p.id === r.id));
      const newIds = newRollouts.map((r) => `${r.id}:${r.target_version}`).join(',') || 'none';
      status = `application=${app.id} version=${app.version} newRollouts=${newIds}`;
      validateHistory(prior, rollouts, newRollouts);
      if (prior.version !== null && app.version < prior.version)
        throw new Error('Application version regressed');
      const target = pinTarget(prior, app, rollouts, newRollouts, targets.get(prior.name));
      targets.set(prior.name, target);
      if (newRollouts.length && app.version > target.version)
        throw new Error('Target container rollout was superseded');
      const rollout = rollouts.find((r) => r.id === target.rolloutId);
      status = `application=${app.id} rollout=${target.rolloutId ?? 'none'} status=${rollout?.status ?? 'direct-create'} version=${app.version} target=${target.version}`;
      statuses.set(prior.name, status);
      log(status);
      if (!rollout) return true; // Direct creation or metadata-only update without a rollout.
      const complete = rolloutCompleted(rollout);
      // The pinned rollout is authoritative: the list can retain N-1 after 100% completion.
      // Neither list nor detail version alone establishes completion during a rollout.
      if (complete && app.version < target.version)
        log(`Container rollout completed with stale application list version (${status})`);
      return complete;
    } catch (error) {
      if (retryRead(error, status)) return false;
      throw new Error(`Container rollout gate failed (${status}): ${errorMessage(error)}`);
    }
  }
  async function poll(): Promise<void> {
    if (now() >= deadline)
      throw new Error(
        `Container rollout timed out after ${options.timeoutMs}ms (${lastStatus()})` +
          (lastReadError ? `; last read error ${lastReadError}` : '')
      );
    let applications: Application[];
    try {
      applications = await api.applications(before.map((prior) => prior.name));
    } catch (error) {
      if (retryRead(error, lastStatus())) return nextPoll();
      throw new Error(`Container rollout gate failed (${lastStatus()}): ${errorMessage(error)}`);
    }
    // Independent application reads can overlap; the next poll always waits for this one.
    const complete = await Promise.all(
      before.map((prior) => checkApplication(prior, applications))
    );
    if (complete.every(Boolean)) return;
    return nextPoll();
  }
  await poll();
}
