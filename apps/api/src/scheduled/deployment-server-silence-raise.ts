/**
 * Raising one silent deployment server: the owner's inbox items and the operator's warning.
 * Shared by the first raise (`deployment-server-silence.ts`) and its bounded retries
 * (`deployment-server-silence-retry.ts`). Nothing here throws, and nothing here touches the
 * server or its app.
 */
import { quotedName } from '@simple-agent-manager/operations';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { ulid } from '../lib/ulid';
import { fileAndNotify } from '../services/inbox/system-errors';
import { persistError } from '../services/observability';

type SilenceKind = 'never_reported' | 'stopped_reporting';

export interface SilentServer {
  id: string;
  user_id: string;
  created_at: string;
  last_heartbeat_at: string | null;
  heartbeat_stale_after_seconds: number;
}

export interface HostedEnvironment {
  id: string;
  project_id: string;
  name: string;
  project_owner_id: string | null;
}

/** Which parts of a raise to attempt. A retry repeats only the parts that did not land. */
export interface RaiseParts {
  owners: boolean;
  warning: boolean;
}

/** Which attempted parts landed. A part that was not attempted reads false. */
export interface RaiseDelivery {
  ownersTold: boolean;
  warned: boolean;
}

/** Rows in `node_health_events` recording that a part of the episode's raise landed. */
export const OWNERS_TOLD_EVENT = 'owners_told';
export const WARNED_EVENT = 'warned';

/** Environments named in one item's title. */
const TITLE_NAMES_MAX = 2;

function silenceKind(server: Pick<SilentServer, 'last_heartbeat_at'>): SilenceKind {
  return server.last_heartbeat_at ? 'stopped_reporting' : 'never_reported';
}

export function episodeOf(server: Pick<SilentServer, 'last_heartbeat_at' | 'created_at'>): string {
  return server.last_heartbeat_at ?? server.created_at;
}

export function silenceReason(server: Pick<SilentServer, 'last_heartbeat_at'>): string {
  return `deployment_server_${silenceKind(server)}`;
}

/** Stable per kind, so the hourly triage groups every server's episode into one signature. */
function silenceMessage(kind: SilenceKind): string {
  return kind === 'never_reported'
    ? 'Deployment server never reported after it was created'
    : 'Deployment server stopped reporting';
}

function minutesSince(iso: string, now: number): number {
  return Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
}

/** The owner's item. Plain words, no hostnames: an app's domain is the user's business. */
function silenceInboxText(
  kind: SilenceKind,
  environments: readonly Pick<HostedEnvironment, 'name'>[],
  silentMinutes: number
): { title: string; body: string } {
  const names = environments.slice(0, TITLE_NAMES_MAX).map((e) => quotedName(e.name, 'an app'));
  const more = environments.length - names.length;
  const which = `${names.join(' and ')}${more > 0 ? ` and ${more} more` : ''}`;
  const title =
    kind === 'never_reported'
      ? `The server for ${which} never checked in`
      : `The server for ${which} stopped checking in`;
  const since =
    kind === 'never_reported'
      ? `SAM has not heard from this server since it was created, ${silentMinutes} minutes ago.`
      : `SAM has not heard from this server for ${silentMinutes} minutes.`;
  const body = [
    since,
    'Your app may still be serving visitors. SAM has not stopped, restarted, redeployed or deleted anything because of this.',
    'Open the deployment and check whether the app answers. If it does not, deploy it again or ask an agent to look. If it does, the server can no longer report to SAM, so new deploys will not reach it until an operator repairs its connection. This item closes by itself when the server checks in again.',
  ].join('\n\n');
  return { title, body };
}

/** The environments each server hosts, with each project's owner, in one read. */
export async function readHostedEnvironments(
  env: Env,
  servers: readonly Pick<SilentServer, 'id'>[]
): Promise<Map<string, HostedEnvironment[]>> {
  const rows = await env.DATABASE.prepare(
    `SELECT de.node_id, de.id, de.project_id, de.name, p.user_id AS project_owner_id
       FROM deployment_environments de
       LEFT JOIN projects p ON p.id = de.project_id
      WHERE de.node_id IN (${servers.map(() => '?').join(', ')})
      ORDER BY de.node_id, de.project_id, de.name, de.id`
  )
    .bind(...servers.map((server) => server.id))
    .all<HostedEnvironment & { node_id: string }>();
  const byServer = new Map<string, HostedEnvironment[]>();
  for (const row of rows.results ?? []) {
    byServer.set(row.node_id, [...(byServer.get(row.node_id) ?? []), row]);
  }
  return byServer;
}

/**
 * Never throws: filing and the warning each catch their own failures. Re-filing an item that is
 * already open only updates it (same dedupe key), so a retry does not notify the owner twice.
 */
export async function raiseSilence(
  env: Env,
  server: SilentServer,
  environments: readonly HostedEnvironment[],
  linksMax: number,
  now: Date,
  parts: RaiseParts,
  attempt: number
): Promise<RaiseDelivery> {
  const kind = silenceKind(server);
  const silentMinutes = minutesSince(episodeOf(server), now.getTime());

  let ownerItemsFiled = 0;
  let ownerItemsNotFiled = 0;
  if (parts.owners) {
    const byProject = new Map<string, HostedEnvironment[]>();
    for (const environment of environments) {
      byProject.set(environment.project_id, [
        ...(byProject.get(environment.project_id) ?? []),
        environment,
      ]);
    }
    for (const [projectId, projectEnvironments] of byProject) {
      const { title, body } = silenceInboxText(kind, projectEnvironments, silentMinutes);
      const item = {
        projectId,
        source: 'server' as const,
        subjectId: server.id,
        title,
        body,
        actions: [],
        links: projectEnvironments.slice(0, Math.max(0, linksMax)).map((environment) => ({
          kind: 'url' as const,
          id: `https://app.${env.BASE_DOMAIN}/projects/${projectId}/deployments/${environment.id}`,
          label: environment.name,
        })),
      };
      // fileAndNotify never throws; a failure is logged there. The server's owner may no longer
      // be a member of the project, so the project's owner is asked instead.
      let filed = await fileAndNotify(env, { ...item, assigneeUserId: server.user_id });
      const projectOwner = projectEnvironments[0]?.project_owner_id;
      if (!filed && projectOwner && projectOwner !== server.user_id) {
        filed = await fileAndNotify(env, { ...item, assigneeUserId: projectOwner });
      }
      if (filed) ownerItemsFiled += 1;
      else ownerItemsNotFiled += 1;
    }
  }

  const context = {
    kind,
    attempt,
    lastHeartbeatAt: server.last_heartbeat_at,
    createdAt: server.created_at,
    silentMinutes,
    staleAfterSeconds: server.heartbeat_stale_after_seconds,
    environmentIds: environments.map((e) => e.id),
    ownersAttempted: parts.owners,
    ownerItemsFiled,
    ownerItemsNotFiled,
    action: 'reported_only',
  };
  log.warn('deployment_server_silence.raised', { nodeId: server.id, ...context });
  // Written after filing so it records whether the owner was told. persistError never throws.
  const warned = parts.warning
    ? await persistError(
        env.OBSERVABILITY_DATABASE,
        {
          source: 'api',
          level: 'warn',
          message: silenceMessage(kind),
          context,
          nodeId: server.id,
          userId: server.user_id,
        },
        env
      )
    : false;
  return { ownersTold: parts.owners && ownerItemsNotFiled === 0, warned };
}

/**
 * Records the parts of each raise that landed, in one batch. A retry reads these rows to decide
 * what is left. A failure here is logged, not thrown: the worst case is one repeated part.
 */
export async function recordDelivery(
  env: Env,
  delivered: readonly { server: SilentServer; delivery: RaiseDelivery }[],
  nowIso: string
): Promise<void> {
  const rows = delivered.flatMap(({ server, delivery }) => [
    ...(delivery.ownersTold ? [{ server, event: OWNERS_TOLD_EVENT }] : []),
    ...(delivery.warned ? [{ server, event: WARNED_EVENT }] : []),
  ]);
  if (rows.length === 0) return;
  try {
    await env.DATABASE.batch(
      rows.map(({ server, event }) =>
        env.DATABASE.prepare(
          `INSERT OR IGNORE INTO node_health_events
             (id, node_id, episode_started_at, event, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).bind(ulid(), server.id, episodeOf(server), event, silenceReason(server), nowIso)
      )
    );
  } catch (error) {
    log.error('deployment_server_silence.delivery_record_failed', {
      nodeIds: delivered.map(({ server }) => server.id),
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
