import { sql } from 'drizzle-orm';
import * as v from 'valibot';

import type { Env } from '../env';
import { log } from '../lib/logger';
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
    v.pipe(v.string(), v.maxLength(253), v.regex(/^[a-z0-9][a-z0-9.-]*$/)),
    v.pipe(v.string(), v.ipv6()),
  ]),
  port: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535)),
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

// The outer select has only one table. Drizzle removes its qualifier from
// column expressions, which would resolve project_id against the inner table.
export function workspacePreviewAudit() {
  return sql<number>`EXISTS(SELECT 1 FROM project_runtime_env_vars e WHERE e.project_id = workspaces.project_id AND e.env_key='SAM_NETWORK_AUDIT' AND e.is_secret=0 AND e.stored_value='1' AND (e.expires_at IS NULL OR e.expires_at>${Date.now()}))`;
}

async function enabled(env: Env, projectId: string, since = Date.now()) {
  const row = await env.DATABASE.prepare(
    "SELECT 1 FROM project_runtime_env_vars WHERE project_id=? AND env_key='SAM_NETWORK_AUDIT' AND is_secret=0 AND stored_value='1' AND (expires_at IS NULL OR expires_at>?) AND julianday(updated_at)<=julianday(?)"
  )
    .bind(projectId, Date.now(), new Date(since).toISOString())
    .first();
  return row != null;
}

export async function storeNetworkAudit(env: Env, meta: Attribution, raw: unknown) {
  const parsed = v.safeParse(batch, raw);
  if (!parsed.success) return;
  const now = Date.now();
  if (
    !Number.isSafeInteger(meta.endedAt) ||
    meta.endedAt > now + 60000 ||
    !Number.isSafeInteger(meta.startedAt) ||
    meta.startedAt < 0 ||
    meta.startedAt > meta.endedAt ||
    !(await enabled(env, meta.projectId, meta.startedAt))
  )
    return;
  const expiration = Math.floor((meta.endedAt + (await retentionDays(env)) * MS_PER_DAY) / 1000);
  if (expiration <= now / 1000 + 60) return;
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

export async function getNetworkAudit(env: Env, projectId: string) {
  const [active, days, limit, list] = await Promise.all([
    enabled(env, projectId),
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
      merge(rows, row.output, parsed.output.sessionId);
    }
  }
  return {
    enabled: active,
    retentionDays: days,
    coverage: `Partial. Incoming requests cover SAM port previews by approximate edge country. Outgoing connections cover successful HTTPS proxy tunnels only. Direct connections, clients ignoring proxy settings and existing proxies are excluded. Bytes include TLS overhead. Up to ${MAX_UPLOADS} newest uploads over ${days} ${days === 1 ? 'day' : 'days'} and ${limit} most recent entries per list.`,
    truncated: truncated || rows.size > limit || previews.size > limit,
    previews: [...previews.values()].sort(recentPreviews).slice(0, limit),
    rows: [...rows.values()].sort(recentDestinations).slice(0, limit),
  };
}
