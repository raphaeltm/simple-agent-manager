/**
 * Deployment servers that stop reporting (token-flow review item 7). A deployment server whose
 * agent can no longer report keeps serving its app, so nothing fails and nothing alerts: the
 * only symptom is an absence. This step makes it visible and does nothing else. It never stops,
 * deletes, restarts or redeploys a server or its app, and it never writes `nodes.health_status`,
 * which placement reads (`deployment-node-admission.ts`).
 *
 * Each tick, in one isolated step of the operational cron:
 * 1. Running deployment servers silent past their own stale bound
 *    (`heartbeat_stale_after_seconds`), longest silent first, at most `deploymentSilenceScanCap`;
 *    the rest are counted and logged.
 * 2. Each gets one `silent` row in `node_health_events` per episode. The episode is the last
 *    heartbeat, or the creation time for a server that never reported, and the reason says which.
 * 3. A server is raised once per episode, only when it has been silent for
 *    `deploymentSilenceRaiseAfterMinutes` (at least three times its stale bound), an earlier
 *    sweep already recorded it silent, and nothing was raised for it inside
 *    `deploymentSilenceFlapHours`. At most `deploymentSilenceRaisesPerTick` per tick. The
 *    environments are read first, then the raise is claimed with a `raised` row, then it files
 *    one inbox item per project the server hosts (for the server's owner, or the project's
 *    owner when that fails) and one `platform_errors` warning recording whether the owner was
 *    told (the hourly triage turns it into an incident). The parts that landed are recorded
 *    (`owners_told`, `warned`). Servers held by the flap limit are scanned last.
 * 4. Parts that did not land are retried for a server still silent in the same episode, with the
 *    raise slots left free this tick (`deployment-server-silence-retry.ts`).
 * 5. Items close when the server reports again, stops running or is gone, or no longer hosts an
 *    environment of that project.
 *
 * D1 round trips per tick: settings (1), candidates (1), retry read (1), close scan (1) when idle.
 * With silent servers: one batched `silent` insert and one flap read; with raises or retries due,
 * one environments read, one inbox-limits read, one batched claim and one batched delivery record
 * per pass, then per raise one observability insert and one filing per project (about five, twice
 * when it falls back to the project's owner), and one write per closed item (at most four times
 * the raise cap). Retries share the raise cap. At the defaults (2 raises, 8 closes, one project per
 * server) a raise tick is about 27 when the owner can be told and about 37 at worst.
 */
import { getInboxLimits } from '@simple-agent-manager/operations';

import type { Env } from '../env';
import { chunk } from '../lib/d1-limits';
import { log, serializeError } from '../lib/logger';
import { ulid } from '../lib/ulid';
import { resolveFleetOpsSettings } from '../services/fleet-ops/settings';
import { resolveSystemErrorFor } from '../services/inbox/system-error-resolve';
import { systemErrorDeps } from '../services/inbox/system-errors';
import {
  episodeOf,
  type RaiseDelivery,
  raiseSilence,
  readHostedEnvironments,
  recordDelivery,
  silenceReason,
  type SilentServer,
} from './deployment-server-silence-raise';
import { retryUndeliveredRaises } from './deployment-server-silence-retry';

export interface DeploymentServerSilenceSettings {
  deploymentSilenceRaiseAfterMinutes: number;
  deploymentSilenceFlapHours: number;
  deploymentSilenceScanCap: number;
  deploymentSilenceRaisesPerTick: number;
  deploymentSilenceDeliveryRetries: number;
}

export interface DeploymentServerSilenceResult {
  /** Silent servers looked at this tick. */
  scanned: number;
  /** Silent servers past the scan cap, left for a later tick. */
  leftOver: number;
  /** Episodes first recorded this tick. */
  recorded: number;
  /** Episodes raised this tick. */
  raised: number;
  /** Episodes due to be raised but held by the per-tick cap. */
  raiseDeferred: number;
  /** Episodes due but held by the flap limit. */
  flapHeld: number;
  /** Retries of raises whose owner items or warning did not land. */
  retried: number;
  /** Retries after which nothing more is tried for the episode. */
  retryAbandoned: number;
  /** Inbox items closed this tick. */
  closed: number;
}

interface ScannedServer extends SilentServer {
  total: number;
}

const KEY_PREFIX = 'error:server:';
/** Ids per flap read; well under the bound-parameter ceiling with one reserved bind. */
const FLAP_READ_CHUNK = 90;
/** A raise waits for at least this many stale bounds of silence, whatever the setting says. */
const MIN_STALE_BOUNDS_BEFORE_RAISE = 3;

/** How long a server must be silent before it is raised: the setting, or three stale bounds. */
export function raiseAfterMs(
  server: Pick<SilentServer, 'heartbeat_stale_after_seconds'>,
  settings: Pick<DeploymentServerSilenceSettings, 'deploymentSilenceRaiseAfterMinutes'>
): number {
  return Math.max(
    settings.deploymentSilenceRaiseAfterMinutes * 60_000,
    MIN_STALE_BOUNDS_BEFORE_RAISE * Math.max(1, server.heartbeat_stale_after_seconds) * 1000
  );
}

async function resolveSettings(env: Env): Promise<DeploymentServerSilenceSettings> {
  const settings = await resolveFleetOpsSettings(env);
  return {
    deploymentSilenceRaiseAfterMinutes: settings.deploymentSilenceRaiseAfterMinutes,
    deploymentSilenceFlapHours: settings.deploymentSilenceFlapHours,
    deploymentSilenceScanCap: settings.deploymentSilenceScanCap,
    deploymentSilenceRaisesPerTick: settings.deploymentSilenceRaisesPerTick,
    deploymentSilenceDeliveryRetries: settings.deploymentSilenceDeliveryRetries,
  };
}

/**
 * Raising, retrying and closing always all run. A failure in any is logged and, after the others
 * have run, rethrown, so the cron's step isolation records the step as failed rather than as a tick that
 * found nothing. A settings failure throws before either half.
 */
export async function runDeploymentServerSilenceSweep(
  env: Env,
  now: Date = new Date(),
  settingsOverride?: DeploymentServerSilenceSettings
): Promise<DeploymentServerSilenceResult> {
  const settings = settingsOverride ?? (await resolveSettings(env));
  const result: DeploymentServerSilenceResult = {
    scanned: 0,
    leftOver: 0,
    recorded: 0,
    raised: 0,
    raiseDeferred: 0,
    flapHeld: 0,
    retried: 0,
    retryAbandoned: 0,
    closed: 0,
  };
  const failures: unknown[] = [];
  try {
    await recordAndRaise(env, now, settings, result);
  } catch (error) {
    failures.push(error);
    log.error('deployment_server_silence.raise_failed', serializeError(error));
  }
  try {
    const retries = await retryUndeliveredRaises(
      env,
      now,
      settings,
      settings.deploymentSilenceRaisesPerTick - result.raised
    );
    result.retried = retries.retried;
    result.retryAbandoned = retries.abandoned;
  } catch (error) {
    failures.push(error);
    log.error('deployment_server_silence.retry_failed', serializeError(error));
  }
  try {
    result.closed = await closeRecovered(env, now, settings);
  } catch (error) {
    failures.push(error);
    log.error('deployment_server_silence.close_failed', serializeError(error));
  }
  if (result.scanned > 0 || result.retried > 0 || result.closed > 0) {
    log.info('deployment_server_silence.sweep', { ...result });
  }
  if (failures.length > 0) throw failures[0];
  return result;
}

async function recordAndRaise(
  env: Env,
  now: Date,
  settings: DeploymentServerSilenceSettings,
  result: DeploymentServerSilenceResult
): Promise<void> {
  const nowIso = now.toISOString();
  const flapSince = new Date(
    now.getTime() - settings.deploymentSilenceFlapHours * 3_600_000
  ).toISOString();
  const silent = await env.DATABASE.prepare(
    `SELECT id, user_id, created_at, last_heartbeat_at, heartbeat_stale_after_seconds,
            COUNT(*) OVER () AS total
       FROM nodes
      WHERE status = 'running' AND node_role = 'deployment' AND runtime = 'vm'
        AND (julianday(?) - julianday(COALESCE(last_heartbeat_at, created_at))) * 86400.0
            > MAX(1, heartbeat_stale_after_seconds)
        -- An episode already raised needs nothing more until the server reports again. Leaving
        -- it in the scan would let long-silent servers hold every slot, so a server that goes
        -- quiet later would never be looked at.
        AND NOT EXISTS (
          SELECT 1 FROM node_health_events e
           WHERE e.node_id = nodes.id
             AND e.episode_started_at = COALESCE(nodes.last_heartbeat_at, nodes.created_at)
             AND e.event = 'raised'
        )
      -- Servers raised inside the flap window wait out the window anyway; they go last so
      -- they cannot hold the slots of servers that could be raised now.
      ORDER BY EXISTS (
                 SELECT 1 FROM node_health_events f
                  WHERE f.node_id = nodes.id AND f.event = 'raised' AND f.created_at > ?
               ) ASC,
               julianday(COALESCE(last_heartbeat_at, created_at)) ASC, id ASC
      LIMIT ?`
  )
    .bind(nowIso, flapSince, settings.deploymentSilenceScanCap)
    .all<ScannedServer>();
  const servers = silent.results ?? [];
  result.scanned = servers.length;
  result.leftOver = Math.max(0, Number(servers[0]?.total ?? 0) - servers.length);
  if (servers.length === 0) return;

  const inserted = await env.DATABASE.batch(
    servers.map((server) =>
      env.DATABASE.prepare(
        `INSERT OR IGNORE INTO node_health_events
           (id, node_id, episode_started_at, event, reason, created_at)
         VALUES (?, ?, ?, 'silent', ?, ?)`
      ).bind(ulid(), server.id, episodeOf(server), silenceReason(server), nowIso)
    )
  );
  // An ignored insert means an earlier sweep already saw this episode: the second sighting a
  // raise needs, so a server first noticed this tick is never raised on the same tick.
  const seenBefore = servers.filter((_, index) => (inserted[index]?.meta.changes ?? 0) === 0);
  result.recorded = servers.length - seenBefore.length;

  const due = seenBefore.filter(
    (server) => now.getTime() - Date.parse(episodeOf(server)) >= raiseAfterMs(server, settings)
  );
  if (due.length === 0) return;

  const recentlyRaised = new Set<string>();
  for (const ids of chunk(
    due.map((server) => server.id),
    FLAP_READ_CHUNK
  )) {
    const rows = await env.DATABASE.prepare(
      `SELECT DISTINCT node_id FROM node_health_events
        WHERE event = 'raised' AND created_at > ? AND node_id IN (${ids.map(() => '?').join(', ')})`
    )
      .bind(flapSince, ...ids)
      .all<{ node_id: string }>();
    for (const row of rows.results ?? []) recentlyRaised.add(row.node_id);
  }
  const eligible = due.filter((server) => !recentlyRaised.has(server.id));
  result.flapHeld = due.length - eligible.length;
  const selected = eligible.slice(0, settings.deploymentSilenceRaisesPerTick);
  result.raiseDeferred = eligible.length - selected.length;
  if (selected.length === 0) return;

  // Everything a raise needs is read before the claim, so a read that fails leaves nothing
  // claimed and the next tick tries again.
  const hostedBy = await readHostedEnvironments(env, selected);
  const linksMax = (await getInboxLimits(systemErrorDeps(env))).linksMax;

  // Claim before raising: of two overlapping sweeps, exactly one raises each episode. Nothing a
  // raise does throws, so a part that fails is recorded as missing and retried by
  // `retryUndeliveredRaises`. If the Worker is killed between the claim and the record, the
  // episode reads as undelivered and the retry repeats it.
  const claims = await env.DATABASE.batch(
    selected.map((server) =>
      env.DATABASE.prepare(
        `INSERT OR IGNORE INTO node_health_events
           (id, node_id, episode_started_at, event, reason, created_at)
         VALUES (?, ?, ?, 'raised', ?, ?)`
      ).bind(ulid(), server.id, episodeOf(server), silenceReason(server), nowIso)
    )
  );
  const delivered: { server: SilentServer; delivery: RaiseDelivery }[] = [];
  for (const [index, server] of selected.entries()) {
    if ((claims[index]?.meta.changes ?? 0) !== 1) continue;
    result.raised += 1;
    const delivery = await raiseSilence(
      env,
      server,
      hostedBy.get(server.id) ?? [],
      linksMax,
      now,
      { owners: true, warning: true },
      1
    );
    delivered.push({ server, delivery });
  }
  await recordDelivery(env, delivered, nowIso);
}

/**
 * Close items whose server reported again, stopped running or is gone, or no longer hosts an
 * environment of the item's project. Only closable items are returned, so a server that is still
 * silent never holds a slot.
 */
async function closeRecovered(
  env: Env,
  now: Date,
  settings: DeploymentServerSilenceSettings
): Promise<number> {
  const rows = await env.DATABASE.prepare(
    `SELECT a.project_id, a.dedupe_key, n.id AS node_id, n.status AS node_status,
            EXISTS (SELECT 1 FROM deployment_environments de
                     WHERE de.node_id = n.id AND de.project_id = a.project_id) AS hosts
       FROM asks a
       LEFT JOIN nodes n ON n.id = substr(a.dedupe_key, ${KEY_PREFIX.length + 1})
      WHERE a.kind = 'error' AND a.dedupe_key IS NOT NULL
        AND a.dedupe_key >= 'error:server:' AND a.dedupe_key < 'error:server;'
        AND a.status IN ('open', 'archived')
        AND (n.id IS NULL OR n.status != 'running'
          OR NOT EXISTS (SELECT 1 FROM deployment_environments de
                          WHERE de.node_id = n.id AND de.project_id = a.project_id)
          OR (julianday(?) - julianday(COALESCE(n.last_heartbeat_at, n.created_at))) * 86400.0
             <= MAX(1, n.heartbeat_stale_after_seconds))
      ORDER BY a.updated_at ASC
      LIMIT ?`
  )
    .bind(now.toISOString(), settings.deploymentSilenceRaisesPerTick * 4)
    .all<{
      project_id: string;
      dedupe_key: string;
      node_id: string | null;
      node_status: string | null;
      hosts: number;
    }>();
  let closed = 0;
  for (const row of rows.results ?? []) {
    const gone = !row.node_id || row.node_status !== 'running' || Number(row.hosts) === 0;
    // resolveSystemErrorFor never throws.
    closed += await resolveSystemErrorFor(env, {
      projectId: row.project_id,
      source: 'server',
      subjectId: row.dedupe_key.slice(KEY_PREFIX.length),
      resolution: gone ? 'cancelled' : 'recovered',
    });
  }
  return closed;
}
