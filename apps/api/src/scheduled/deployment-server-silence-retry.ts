/**
 * Bounded retries for a silence raise whose owner items or operator warning did not land.
 *
 * The first raise claims the episode with a `raised` row, so the scan never looks at it again.
 * Filing and the warning never throw, so a failed write would otherwise be lost for the whole
 * episode. Each part that lands is recorded (`owners_told`, `warned`); this pass repeats the
 * missing parts for a server that is still silent in the same episode, at most
 * `deploymentSilenceDeliveryRetries` times, spaced by `deploymentSilenceRaiseAfterMinutes`, and
 * only with the raise slots the first raises left free this tick. Each attempt is claimed with a
 * `retry` row (reason `attempt:N`), so two overlapping sweeps make one attempt. An episode that
 * has used its retries leaves the candidate set, and the last failed attempt is logged.
 */
import { getInboxLimits } from '@simple-agent-manager/operations';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import { systemErrorDeps } from '../services/inbox/system-errors';
import {
  episodeOf,
  OWNERS_TOLD_EVENT,
  raiseSilence,
  readHostedEnvironments,
  recordDelivery,
  type SilentServer,
  WARNED_EVENT,
} from './deployment-server-silence-raise';

export const RETRY_EVENT = 'retry';

export interface DeliveryRetrySettings {
  deploymentSilenceRaiseAfterMinutes: number;
  deploymentSilenceDeliveryRetries: number;
}

export interface DeliveryRetryResult {
  /** Retries made this tick. */
  retried: number;
  /** Episodes whose raise is now fully delivered after a retry this tick. */
  delivered: number;
  /** Episodes whose last retry failed this tick; nothing more is tried for them. */
  abandoned: number;
}

interface RetryCandidate extends SilentServer {
  owners_told: number;
  warned: number;
  retries: number;
}

/**
 * Never more than `slots` attempts. One read when nothing is due; with retries due, one claim
 * batch, one environments read and one inbox-limits read, the raise itself, and one record batch.
 */
export async function retryUndeliveredRaises(
  env: Env,
  now: Date,
  settings: DeliveryRetrySettings,
  slots: number
): Promise<DeliveryRetryResult> {
  const result: DeliveryRetryResult = { retried: 0, delivered: 0, abandoned: 0 };
  const maxRetries = settings.deploymentSilenceDeliveryRetries;
  if (slots <= 0 || maxRetries <= 0) return result;
  const nowIso = now.toISOString();
  const retryBefore = new Date(
    now.getTime() - settings.deploymentSilenceRaiseAfterMinutes * 60_000
  ).toISOString();

  // Driven from the running deployment servers that are still silent, so the read stays small
  // and an episode ends as soon as its server reports again. Event rows are found through the
  // episode index (node_id, episode_started_at, event, reason).
  const due = await env.DATABASE.prepare(
    `WITH silent AS (
       SELECT id, user_id, created_at, last_heartbeat_at, heartbeat_stale_after_seconds,
              COALESCE(last_heartbeat_at, created_at) AS episode
         FROM nodes
        WHERE status = 'running' AND node_role = 'deployment' AND runtime = 'vm'
          AND (julianday(?) - julianday(COALESCE(last_heartbeat_at, created_at))) * 86400.0
              > MAX(1, heartbeat_stale_after_seconds)
     ), state AS (
       SELECT s.*,
              EXISTS (SELECT 1 FROM node_health_events e WHERE e.node_id = s.id
                       AND e.episode_started_at = s.episode AND e.event = ?) AS owners_told,
              EXISTS (SELECT 1 FROM node_health_events e WHERE e.node_id = s.id
                       AND e.episode_started_at = s.episode AND e.event = ?) AS warned,
              (SELECT COUNT(*) FROM node_health_events e WHERE e.node_id = s.id
                  AND e.episode_started_at = s.episode AND e.event = ?) AS retries,
              (SELECT MAX(e.created_at) FROM node_health_events e WHERE e.node_id = s.id
                  AND e.episode_started_at = s.episode AND e.event IN ('raised', ?)) AS last_attempt
         FROM silent s
        WHERE EXISTS (SELECT 1 FROM node_health_events e WHERE e.node_id = s.id
                       AND e.episode_started_at = s.episode AND e.event = 'raised')
     )
     SELECT id, user_id, created_at, last_heartbeat_at, heartbeat_stale_after_seconds,
            owners_told, warned, retries
       FROM state
      WHERE (owners_told = 0 OR warned = 0) AND retries < ? AND last_attempt <= ?
      ORDER BY last_attempt ASC, id ASC
      LIMIT ?`
  )
    .bind(
      nowIso,
      OWNERS_TOLD_EVENT,
      WARNED_EVENT,
      RETRY_EVENT,
      RETRY_EVENT,
      maxRetries,
      retryBefore,
      slots
    )
    .all<RetryCandidate>();
  const candidates = due.results ?? [];
  if (candidates.length === 0) return result;

  const hostedBy = await readHostedEnvironments(env, candidates);
  const linksMax = (await getInboxLimits(systemErrorDeps(env))).linksMax;
  const claims = await env.DATABASE.batch(
    candidates.map((server) =>
      env.DATABASE.prepare(
        `INSERT OR IGNORE INTO node_health_events
           (id, node_id, episode_started_at, event, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(
        ulid(),
        server.id,
        episodeOf(server),
        RETRY_EVENT,
        `attempt:${Number(server.retries) + 1}`,
        nowIso
      )
    )
  );

  const delivered: { server: SilentServer; delivery: { ownersTold: boolean; warned: boolean } }[] =
    [];
  for (const [index, server] of candidates.entries()) {
    if ((claims[index]?.meta.changes ?? 0) !== 1) continue;
    result.retried += 1;
    const ownersPending = Number(server.owners_told) === 0;
    const warningPending = Number(server.warned) === 0;
    const attempt = Number(server.retries) + 2;
    const delivery = await raiseSilence(
      env,
      server,
      hostedBy.get(server.id) ?? [],
      linksMax,
      now,
      { owners: ownersPending, warning: warningPending },
      attempt
    );
    delivered.push({ server, delivery });
    const complete =
      (!ownersPending || delivery.ownersTold) && (!warningPending || delivery.warned);
    if (complete) {
      result.delivered += 1;
    } else if (Number(server.retries) + 1 >= maxRetries) {
      result.abandoned += 1;
      log.error('deployment_server_silence.delivery_abandoned', {
        nodeId: server.id,
        attempts: attempt,
        ownersTold: !ownersPending || delivery.ownersTold,
        warned: !warningPending || delivery.warned,
      });
    }
  }
  await recordDelivery(env, delivered, nowIso);
  return result;
}
