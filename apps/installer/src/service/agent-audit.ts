// The agent API's audit log and rate limits, in the coordinator's storage.
//
// The log also records the owner's one-off approvals that agents can never make: crossing a
// replaced GitHub history (history-replaced.ts, jobs.ts), with the commits on both sides.
//
// Every call from a verified principal is recorded: who (issuer, project, user, task), what,
// which commit or job, the result and when. Tokens, push tokens and other secrets are never
// passed here, so they can never be stored or shown. Calls refused before a token verified are
// only counted: recording them would let anyone push real entries out of the bounded log.
//
// Rate limits are fixed hourly windows. The coordinator handles one request at a time
// (coordinator.ts, `queue`), so these read-modify-writes cannot interleave.
import { positive } from './html';
import type { ServiceContext } from './types';

const AUDIT_KEY = 'agentAudit';
const UNVERIFIED_KEY = 'agentUnverified';
const LIMITS_KEY = 'agentRateLimits';
export const DEFAULT_AGENT_AUDIT_MAX_ENTRIES = 200;
// One stored value holds the log; this keeps it well under the 128 KiB Durable Object value limit.
const AUDIT_ENTRIES_CEILING = 250;
/** Largest serialized audit log kept, well under the 128 KiB Durable Object value limit. */
const AUDIT_MAX_BYTES = 96 * 1024;
export const DEFAULT_AGENT_AUDIT_RETENTION_DAYS = 30;
const RATE_WINDOW_MS = 3600000;
/** Most rate-limit counters kept; the oldest windows are dropped first. */
const MAX_COUNTERS = 500;

export type AgentAction =
  | 'push-token'
  | 'deploy'
  | 'job-status'
  | 'sync'
  | 'queue-reserve'
  | 'queue-status'
  | 'queue-release';

/** An entry of the log: an agent call, or an owner approval agents can never make. */
export type AuditEntry = AgentAuditEntry | OwnerAuditEntry;

/** The owner approved an update across a replaced GitHub history (jobs.ts). */
export interface OwnerAuditEntry {
  at: number;
  actor: 'owner';
  action: 'history-replaced-approved';
  result: 'ok';
  status: number;
  /** The release commit on GitHub main the owner approved. */
  commit: string;
  /** The deployed commit, from the replaced history. */
  previousCommit: string;
}

export interface AgentAuditEntry {
  actor?: undefined;
  at: number;
  action: AgentAction;
  result: 'ok' | 'refused' | 'error';
  /** HTTP status of the answer. */
  status: number;
  /** A fixed reason code, never caller text. */
  reason?: string;
  issuer: string;
  projectId: string;
  userId: string;
  taskId?: string;
  workspaceId?: string;
  commit?: string;
  jobId?: string;
  /** ID of an issued push token (never the token): Cloudflare can revoke it by ID. */
  tokenId?: string;
}
export interface UnverifiedCount {
  count: number;
  lastAt: number;
  lastReason: string;
}

export function auditLimits(service: ServiceContext): { entries: number; retentionMs: number } {
  const env = service.env;
  return {
    entries: positive(
      env.AGENT_AUDIT_MAX_ENTRIES,
      DEFAULT_AGENT_AUDIT_MAX_ENTRIES,
      AUDIT_ENTRIES_CEILING
    ),
    retentionMs:
      positive(env.AGENT_AUDIT_RETENTION_DAYS, DEFAULT_AGENT_AUDIT_RETENTION_DAYS, 365) * 86400000,
  };
}

export async function recordAudit(service: ServiceContext, entry: AuditEntry): Promise<void> {
  const { entries, retentionMs } = auditLimits(service);
  const log = (await service.state.storage.get<AuditEntry[]>(AUDIT_KEY)) ?? [];
  const kept = [entry, ...log]
    .filter((item) => entry.at - item.at <= retentionMs)
    .slice(0, entries);
  // Also bounded by size: verified IDs may each be 256 characters, so the entry count alone
  // could pass Durable Object storage's 128 KiB value limit.
  let size = new TextEncoder().encode(JSON.stringify(kept)).byteLength;
  while (size > AUDIT_MAX_BYTES && kept.length > 1) {
    const dropped = kept.pop();
    size -= new TextEncoder().encode(JSON.stringify(dropped)).byteLength + 1;
  }
  await service.state.storage.put(AUDIT_KEY, kept);
}

/**
 * The newest audit entries first. Owner page views call this outside the coordinator's queue
 * (owner-page.ts): keep its prune a storage read then write with no other await between them,
 * which Durable Object input gates run atomically against a queued recordAudit.
 */
export async function readAudit(service: ServiceContext, limit: number): Promise<AuditEntry[]> {
  const log = (await service.state.storage.get<AuditEntry[]>(AUDIT_KEY)) ?? [];
  // Retention holds without new calls too: expired entries are dropped when the log is read.
  const now = Date.now(),
    { retentionMs } = auditLimits(service);
  const kept = log.filter((item) => now - item.at <= retentionMs);
  if (kept.length !== log.length) await service.state.storage.put(AUDIT_KEY, kept);
  return kept.slice(0, limit);
}

export async function countUnverified(service: ServiceContext, reason: string): Promise<void> {
  const current = await service.state.storage.get<UnverifiedCount>(UNVERIFIED_KEY);
  await service.state.storage.put(UNVERIFIED_KEY, {
    count: (current?.count ?? 0) + 1,
    lastAt: Date.now(),
    lastReason: reason,
  });
}
export async function readUnverified(
  service: ServiceContext
): Promise<UnverifiedCount | undefined> {
  return service.state.storage.get<UnverifiedCount>(UNVERIFIED_KEY);
}

interface Counter {
  windowStart: number;
  count: number;
}

/**
 * Spends one unit of `key`'s hourly budget. Returns 0 when allowed, else the seconds until the
 * window resets. `key` must not contain secrets: it is stored. Each kind has its own table, so
 * many client IPs can never evict a verified principal's counter.
 */
export async function spendRateLimit(
  service: ServiceContext,
  kind: 'ip' | 'principal',
  key: string,
  limit: number,
  now = Date.now()
): Promise<number> {
  const storageKey = LIMITS_KEY + ':' + kind;
  const counters = (await service.state.storage.get<Record<string, Counter>>(storageKey)) ?? {};
  for (const [name, counter] of Object.entries(counters))
    if (now - counter.windowStart >= RATE_WINDOW_MS) delete counters[name];
  let counter = counters[key];
  if (!counter) {
    counter = { windowStart: now, count: 0 };
    counters[key] = counter;
  }
  if (counter.count >= limit)
    return Math.max(1, Math.ceil((counter.windowStart + RATE_WINDOW_MS - now) / 1000));
  counter.count++;
  const names = Object.keys(counters);
  if (names.length > MAX_COUNTERS)
    names
      .sort((a, b) => (counters[a]?.windowStart ?? 0) - (counters[b]?.windowStart ?? 0))
      .slice(0, names.length - MAX_COUNTERS)
      .forEach((name) => delete counters[name]);
  await service.state.storage.put(storageKey, counters);
  return 0;
}
