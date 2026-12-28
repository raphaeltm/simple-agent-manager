import * as v from 'valibot';

import type { Env } from '../env';
import { log } from '../lib/logger';
import { errors } from '../middleware/error';
import { resolveAdminSetting } from './admin-settings';
import { NETWORK_AUDIT_ROW_CEILING } from './admin-settings-core-definitions';
import { MS_PER_DAY } from './workspace-resource-retention';

// One KV bulk read supports 100 keys. At 15 minutes per upload that's up to
// 25 workspace-hours. Expiration is independent of resource sample retention.
const MAX_UPLOADS = 100;
export async function networkAuditMaxRows(env: Env) {
  return Number(await resolveAdminSetting(env, 'operations.networkAuditMaxRows'));
}
async function retentionDays(env: Env) {
  return Number(await resolveAdminSetting(env, 'operations.networkAuditRetentionDays'));
}
const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const destination = v.object({
  host: v.union([
    v.pipe(v.string(), v.maxLength(253), v.regex(/^[a-z0-9_][a-z0-9_.-]*$/)),
    v.pipe(v.string(), v.ipv6()),
  ]),
  port: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535)),
  sessionId: v.optional(v.pipe(v.string(), v.minLength(1))),
  connections: count,
  sentBytes: count,
  receivedBytes: count,
  firstSeen: count,
  lastSeen: count,
});
const preview = v.object({
  port: destination.entries.port,
  source: v.pipe(v.string(), v.regex(/^(?:[A-Z]{2}|Unknown)$/)),
  requests: count,
  lastSeen: count,
});
type Preview = v.InferOutput<typeof preview>;
const batch = v.object({
  previews: v.optional(v.pipe(v.array(v.unknown()), v.maxLength(NETWORK_AUDIT_ROW_CEILING))),
  truncated: v.boolean(),
  rows: v.pipe(v.array(v.unknown()), v.maxLength(NETWORK_AUDIT_ROW_CEILING)),
});
export const NetworkAuditUploadSchema = v.object({
  workspaceId: v.pipe(v.string(), v.minLength(1)),
  nodeId: v.optional(v.nullable(v.string())),
  chunkSequence: count,
  startedAt: count,
  endedAt: count,
  networkAudit: batch,
});
const stored = v.object({ ...batch.entries, sessionId: v.nullable(v.string()) });
type Row = v.InferOutput<typeof destination>;
function recentDestinations(a: Row, b: Row) {
  return b.lastSeen - a.lastSeen || a.host.localeCompare(b.host) || a.port - b.port;
}
function recentPreviews(a: Preview, b: Preview) {
  return b.lastSeen - a.lastSeen || a.source.localeCompare(b.source) || a.port - b.port;
}
interface Attribution {
  projectId: string;
  workspaceId: string;
  sessionId: string | null;
  taskId: string | null;
  chunkId: string;
  startedAt: number;
  endedAt: number;
}

function prefix(projectId: string) {
  return 'network-audit:' + encodeURIComponent(projectId) + ':';
}

// A collector serves multiple chats. Never credit a row to the chat active at flush.
// Validate older chat links in one indexed lookup with three binds even at the row ceiling.
async function reconcileSessions(env: Env, meta: Attribution, rows: Row[], current: string | null) {
  const ids = new Set(
    rows.flatMap((r) => (r.sessionId && r.sessionId !== current ? [r.sessionId] : []))
  );
  if (!ids.size) return false;
  const matches = await env.DATABASE.prepare(
    'SELECT DISTINCT chat_session_id FROM tasks WHERE workspace_id=? AND project_id=? AND chat_session_id IN (SELECT value FROM json_each(?))'
  )
    .bind(meta.workspaceId, meta.projectId, JSON.stringify([...ids]))
    .all();
  for (const match of matches.results) {
    if (typeof match.chat_session_id === 'string') ids.delete(match.chat_session_id);
  }
  for (const row of rows) if (row.sessionId && ids.has(row.sessionId)) delete row.sessionId;
  return ids.size > 0;
}

export async function storeNetworkAudit(
  env: Env,
  meta: Attribution,
  raw: unknown,
  currentSession: string | null = null
) {
  const parsed = v.safeParse(batch, raw);
  if (!parsed.success) throw errors.badRequest('Invalid network report');
  const now = Date.now();
  if (
    !Number.isSafeInteger(meta.endedAt) ||
    !Number.isSafeInteger(meta.startedAt) ||
    meta.startedAt < 0 ||
    meta.startedAt > meta.endedAt
  )
    throw errors.badRequest('Invalid network report interval');
  if (meta.endedAt > now + 60_000)
    throw errors.serviceUnavailable(
      'Network report is ahead of server time. Retry after clock synchronization.'
    );
  const expiration = Math.floor(
    (Math.min(meta.endedAt, now) + (await retentionDays(env)) * MS_PER_DAY) / 1000
  );
  if (expiration <= now / 1000 + 60) throw errors.gone('Network report has expired');
  let truncated = parsed.output.truncated;
  const rows: Row[] = [];
  for (const item of parsed.output.rows) {
    const row = v.safeParse(destination, item);
    if (
      !row.success ||
      row.output.lastSeen > meta.endedAt ||
      row.output.firstSeen < meta.startedAt ||
      row.output.firstSeen > row.output.lastSeen
    ) {
      truncated = true;
      continue;
    }
    rows.push(row.output);
  }
  const previews: Preview[] = [];
  for (const item of parsed.output.previews ?? []) {
    const p = v.safeParse(preview, item);
    if (!p.success || p.output.lastSeen < meta.startedAt || p.output.lastSeen > meta.endedAt) {
      truncated = true;
      continue;
    }
    previews.push(p.output);
  }
  // An agent started before a limit reduction can still upload a larger batch.
  const limit = await networkAuditMaxRows(env);
  truncated ||= rows.length > limit || previews.length > limit;
  rows.sort(recentDestinations).splice(limit);
  previews.sort(recentPreviews).splice(limit);
  if (await reconcileSessions(env, meta, rows, currentSession)) truncated = true;
  // Only persist whitelisted fields. Never include a URL, credentials or message data.
  const order = String(Number.MAX_SAFE_INTEGER - meta.endedAt).padStart(16, '0');
  const key = prefix(meta.projectId) + order + ':' + meta.chunkId;
  await env.KV.put(key, JSON.stringify({ sessionId: meta.sessionId, truncated, rows, previews }), {
    expiration,
  });
}

function merge(
  rows: Map<string, Row & { sessionIds: string[] }>,
  row: Row,
  sessionId: string | null
) {
  const key = row.host + ':' + row.port;
  let current = rows.get(key);
  if (!current) {
    current = { ...row, sessionIds: [] };
    rows.set(key, current);
  } else {
    current.sentBytes += row.sentBytes;
    current.receivedBytes += row.receivedBytes;
    current.connections += row.connections;
    current.firstSeen = Math.min(current.firstSeen, row.firstSeen);
    current.lastSeen = Math.max(current.lastSeen, row.lastSeen);
  }
  if (sessionId && !current.sessionIds.includes(sessionId)) current.sessionIds.push(sessionId);
}

function mergePreviews(previews: Map<string, Preview>, items: unknown[]) {
  let partial = false;
  for (const item of items) {
    const p = v.safeParse(preview, item);
    if (!p.success) {
      partial = true;
      continue;
    }
    const id = p.output.source + ':' + p.output.port;
    const previous = previews.get(id);
    previews.set(id, {
      ...p.output,
      requests: p.output.requests + (previous?.requests ?? 0),
      lastSeen: Math.max(p.output.lastSeen, previous?.lastSeen ?? 0),
    });
  }
  return partial;
}

export async function getNetworkAudit(env: Env, projectId: string, filter?: unknown) {
  const query = typeof filter === 'string' ? filter.trim().toLowerCase() : '';
  const matches = (name: string, port: number) =>
    !query || name.toLowerCase().includes(query) || String(port) === query;
  const [days, limit, list] = await Promise.all([
    retentionDays(env),
    networkAuditMaxRows(env),
    env.KV.list({ prefix: prefix(projectId), limit: MAX_UPLOADS }),
  ]);
  // Apply a shortened window to uploads already stored with a longer TTL.
  const cutoff = Date.now() - days * MS_PER_DAY;
  const offset = prefix(projectId).length;
  const keys = list.keys
    .map((k) => k.name)
    .filter((key) => Number.MAX_SAFE_INTEGER - Number(key.slice(offset, offset + 16)) > cutoff);
  const chunks = keys.length ? await env.KV.get(keys, 'text') : new Map<string, string>();
  let truncated = !list.list_complete;
  const rows = new Map<string, Row & { sessionIds: string[] }>();
  const previews = new Map<string, Preview>();
  for (const key of keys) {
    const raw = chunks.get(key);
    let value: unknown;
    try {
      value = raw ? JSON.parse(raw) : null;
    } catch {
      value = null;
    }
    const parsed = v.safeParse(stored, value);
    if (!parsed.success) {
      truncated = true;
      log.warn('network_audit.invalid_batch', { projectId, position: keys.indexOf(key) });
      continue;
    }
    truncated ||= parsed.output.truncated;
    if (mergePreviews(previews, parsed.output.previews ?? [])) truncated = true;
    for (const item of parsed.output.rows) {
      const row = v.safeParse(destination, item);
      if (!row.success) {
        truncated = true;
        continue;
      }
      const { sessionId, ...observation } = row.output;
      if (matches(observation.host, observation.port))
        merge(rows, observation, sessionId ?? parsed.output.sessionId);
    }
  }
  const sources = [...previews.values()].filter((p) => matches(p.source, p.port));
  return {
    matchingDestinations: rows.size,
    matchingSources: sources.length,
    retentionDays: days,
    coverage: `Partial. Incoming requests cover SAM port previews by approximate edge country. Outgoing connections cover successful HTTPS proxy tunnels only. Direct connections, clients ignoring proxy settings and existing proxies are excluded. Bytes include TLS overhead. Up to ${MAX_UPLOADS} newest uploads over ${days} ${days === 1 ? 'day' : 'days'} and ${limit} most recent entries per list. Search these uploads before the list limit with sessions_read (resource_history, projectNetworkAudit=true, networkAuditFilter) or ?filter= for a host, country or port.`,
    truncated: truncated || rows.size > limit || sources.length > limit,
    previews: sources.sort(recentPreviews).slice(0, limit),
    rows: [...rows.values()].sort(recentDestinations).slice(0, limit),
  };
}
