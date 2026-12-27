/**
 * MCP Token Service
 *
 * Manages task-scoped opaque tokens for authenticating MCP tool calls from
 * agents running inside SAM workspaces. Tokens are stored in KV with a
 * configurable TTL and are validated (not consumed) on each use — unlike
 * bootstrap tokens, MCP tokens are reusable for the task's lifetime.
 *
 * Sliding window: on each validation, the KV TTL is refreshed so that active
 * agents never lose MCP access due to inactivity timeout. Writes are throttled
 * (only refresh when >50% of TTL has elapsed) to avoid excessive KV writes.
 * A hard max lifetime cap ensures tokens are eventually revoked regardless of
 * activity.
 */

import {
  DEFAULT_MCP_TOKEN_MAX_LIFETIME_SECONDS,
  DEFAULT_MCP_TOKEN_TTL_SECONDS,
} from '@simple-agent-manager/shared';

import { log } from '../lib/logger';

/** KV key prefix for MCP tokens */
const MCP_TOKEN_PREFIX = 'mcp:';
/**
 * Successor links: `mcp-successor:<token>` names the token that replaced or renewed it, and
 * lives as long as that successor can. The token's own record (and the link inside it) can
 * expire long before the successor does, so revocation walks these keys instead.
 */
const MCP_SUCCESSOR_PREFIX = 'mcp-successor:';

/** Cloudflare KV's minimum `expirationTtl`. */
export const KV_MIN_EXPIRATION_TTL_SECONDS = 60;

/** How many token records {@link revokeMcpToken} deletes, following replacement links. */
const MAX_REVOCATION_RECORDS = 5;

/** Env vars relevant to MCP token lifecycle */
export interface McpTokenEnv {
  MCP_TOKEN_TTL_SECONDS?: string;
  MCP_TOKEN_MAX_LIFETIME_SECONDS?: string;
}

export type McpInstructionContextType = 'task' | 'conversation' | 'direct-workspace';

export type McpTaskMode = 'task' | 'conversation';

/** Data stored alongside each MCP token in KV */
export interface McpTokenData {
  /**
   * Task ID for task-runner dispatched sessions. Empty string for direct
   * project-chat sessions (no task row exists). Tools that require a real
   * task guard on `!tokenData.taskId` which correctly rejects empty strings.
   */
  taskId: string;
  contextType?: McpInstructionContextType;
  taskMode?: McpTaskMode;
  projectId: string;
  userId: string;
  workspaceId: string;
  chatSessionId?: string;
  agentSessionId?: string;
  /**
   * Credential generation of the workspace runtime the token was issued to
   * (`workspaces.callback_generation`). Absent on tokens issued before generations
   * existed, which then match only a workspace that has never been rotated
   * (`mcp-token-lifecycle.ts`).
   */
  callbackGeneration?: string | null;
  createdAt: string;
  /** ISO timestamp of last sliding window refresh (set on first refresh) */
  lastRefreshedAt?: string;
  /**
   * Set when an exchange (`mcp-token-rotation.ts`) replaced this token. The record then
   * authorizes nothing: it is kept only for the replay window so that an exchange repeated
   * after a lost answer returns the same replacement.
   */
  supersededBy?: McpTokenSupersession;
  /**
   * Set when a renewal (`mcp-token-renewal.ts`) issued a successor with a fresh lifetime.
   * Unlike a supersession this token keeps working until its own hard lifetime, because
   * the running agent holds it until the session is next idle. The link lets a repeated
   * renewal return the same successor and lets revocation reach the successor.
   */
  renewedTo?: McpTokenRenewal;
}

/** The successor a renewal issued for a token, kept on the renewed token's record. */
export interface McpTokenRenewal {
  successorToken: string;
  renewedAt: string;
}

/** The replacement an exchange issued for a token, kept on the replaced token's record. */
export interface McpTokenSupersession {
  successorToken: string;
  /** Credential generation the replacement was issued for (the one the exchange verified). */
  successorCallbackGeneration: string | null;
  supersededAt: string;
}

/** Get MCP token TTL from env or use default (per constitution principle XI) */
export function getMcpTokenTTL(env?: McpTokenEnv): number {
  if (env?.MCP_TOKEN_TTL_SECONDS) {
    const ttl = parseInt(env.MCP_TOKEN_TTL_SECONDS, 10);
    if (!isNaN(ttl) && ttl > 0) {
      return ttl;
    }
  }
  return DEFAULT_MCP_TOKEN_TTL_SECONDS;
}

/** Get MCP token max lifetime from env or use default */
export function getMcpTokenMaxLifetime(env?: McpTokenEnv): number {
  if (env?.MCP_TOKEN_MAX_LIFETIME_SECONDS) {
    const maxLifetime = parseInt(env.MCP_TOKEN_MAX_LIFETIME_SECONDS, 10);
    if (!isNaN(maxLifetime) && maxLifetime > 0) {
      return maxLifetime;
    }
  }
  return DEFAULT_MCP_TOKEN_MAX_LIFETIME_SECONDS;
}

/**
 * When a token reaches its hard lifetime, in epoch milliseconds, or null for a malformed
 * `createdAt` (such a token is refused anyway, see {@link inspectMcpToken}).
 */
export function mcpTokenHardExpiryMs(data: McpTokenData, env?: McpTokenEnv): number | null {
  const createdAtMs = Date.parse(data.createdAt);
  if (isNaN(createdAtMs)) return null;
  return createdAtMs + getMcpTokenMaxLifetime(env) * 1000;
}

/**
 * Generate a cryptographically secure MCP token (256-bit entropy, base64url encoded).
 */
export function generateMcpToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  // base64url encode without padding (explicit loop matches API token generation pattern)
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Store an MCP token in KV with configurable TTL.
 * The token auto-expires after TTL.
 */
export async function storeMcpToken(
  kv: KVNamespace,
  token: string,
  data: McpTokenData,
  env?: McpTokenEnv
): Promise<void> {
  const ttl = getMcpTokenTTL(env);
  await kv.put(`${MCP_TOKEN_PREFIX}${token}`, JSON.stringify(data), {
    expirationTtl: ttl,
  });
}

/**
 * Validate an MCP token and return its associated data.
 * Unlike bootstrap tokens, MCP tokens are NOT consumed on validation —
 * agents may call multiple tools during a single task.
 *
 * Sliding window: if >50% of the TTL has elapsed since the last refresh
 * (or since creation), the KV entry's TTL is extended. This keeps tokens
 * alive for active agents while still expiring idle ones. A hard max
 * lifetime cap (MCP_TOKEN_MAX_LIFETIME_SECONDS) ensures eventual revocation.
 *
 * Fail-closed: if createdAt is malformed or missing, the token is revoked.
 *
 * @returns Token data if valid, null if invalid/expired/max-lifetime-exceeded/superseded
 */
export async function validateMcpToken(
  kv: KVNamespace,
  token: string,
  env?: McpTokenEnv
): Promise<McpTokenData | null> {
  const read = await readMcpToken(kv, token, env);
  if (!read) return null;
  return read.refreshIfDue();
}

/** A stored MCP token that passed its own expiry checks, with its sliding refresh deferred. */
export interface McpTokenRead {
  data: McpTokenData;
  /**
   * Applies the sliding-window refresh when it is due and returns the token data to use.
   * Callers that make a further authorization decision must call this only after that
   * decision accepts the token, so a rejected token does not keep extending its idle TTL.
   */
  refreshIfDue: () => Promise<McpTokenData>;
}

/**
 * What the store holds for a presented token. Only `active` authorizes anything; the other
 * states say why not, so refusals can be recorded and the exchange can replay a replacement.
 */
export type McpTokenInspection =
  | { state: 'missing' }
  | { state: 'invalid_created_at'; data: McpTokenData }
  | { state: 'max_lifetime'; data: McpTokenData; ageSeconds: number }
  | { state: 'superseded'; data: McpTokenData; supersession: McpTokenSupersession }
  | { state: 'active'; read: McpTokenRead };

/**
 * Reads a presented token and classifies it. Malformed and over-age records are deleted
 * (best effort), exactly as before; a superseded record is left for its replay window.
 * Logs nothing: {@link readMcpToken} records refusals for authorization callers.
 */
export async function inspectMcpToken(
  kv: KVNamespace,
  token: string,
  env?: McpTokenEnv
): Promise<McpTokenInspection> {
  const key = `${MCP_TOKEN_PREFIX}${token}`;
  const data = await kv.get<McpTokenData>(key, { type: 'json' });
  if (!data) return { state: 'missing' };

  if (data.supersededBy) {
    return { state: 'superseded', data, supersession: data.supersededBy };
  }

  const now = Date.now();
  const ttl = getMcpTokenTTL(env);
  const maxLifetime = getMcpTokenMaxLifetime(env);

  // Fail-closed: reject and revoke tokens with malformed createdAt.
  // Best-effort delete — KV errors must not turn an expiry into a 500.
  const createdAtMs = Date.parse(data.createdAt);
  if (isNaN(createdAtMs)) {
    void kv.delete(key).catch(() => {});
    return { state: 'invalid_created_at', data };
  }

  // Hard max lifetime cap: reject tokens older than maxLifetime regardless of activity.
  // Best-effort delete — the KV TTL will expire the entry eventually anyway.
  const ageSeconds = (now - createdAtMs) / 1000;
  if (ageSeconds > maxLifetime) {
    void kv.delete(key).catch(() => {});
    return { state: 'max_lifetime', data, ageSeconds };
  }

  // Sliding window: refresh KV TTL if >50% of TTL has elapsed since last refresh.
  // NOTE: This is a non-atomic read-modify-write over KV. Under concurrent MCP tool
  // calls from a single agent, multiple Workers may read the same data and all fire a
  // KV write near the refresh boundary. This produces redundant but correct writes —
  // the max lifetime cap is enforced on every read regardless of write ordering.
  const lastRefreshMs = data.lastRefreshedAt ? Date.parse(data.lastRefreshedAt) : createdAtMs;
  const elapsedSinceRefresh = (now - lastRefreshMs) / 1000;
  const refreshThreshold = ttl * 0.5;

  const refreshIfDue = async (): Promise<McpTokenData> => {
    if (elapsedSinceRefresh <= refreshThreshold) return data;
    const updatedData: McpTokenData = { ...data, lastRefreshedAt: new Date(now).toISOString() };
    // Cap the remaining TTL so it doesn't extend past max lifetime
    const remainingMaxLifetime = maxLifetime - ageSeconds;
    const effectiveTtl = Math.min(ttl, Math.floor(remainingMaxLifetime));
    // KV refuses an expirationTtl under 60 seconds. A token that close to its hard lifetime
    // keeps its current expiry instead of failing the caller's read.
    if (effectiveTtl < KV_MIN_EXPIRATION_TTL_SECONDS) return data;
    await kv.put(key, JSON.stringify(updatedData), { expirationTtl: effectiveTtl });
    return updatedData;
  };

  return { state: 'active', read: { data, refreshIfDue } };
}

/**
 * Short, non-reversible label for a token, so refusals of one token can be grouped in logs
 * without recording the token. Never log the token itself.
 */
export async function mcpTokenFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest).slice(0, 6), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}

/**
 * Records why a presented token authorizes nothing. Before this, a token that reached its
 * hard lifetime was deleted silently and the caller's 401 left no trace, so a session that
 * lost its tools could not be told apart from one that never called them.
 */
async function logMcpTokenRefusal(
  token: string,
  inspection: Exclude<McpTokenInspection, { state: 'active' }>
): Promise<void> {
  const data = inspection.state === 'missing' ? null : inspection.data;
  log.info('mcp_token.refused', {
    reason: inspection.state,
    tokenFingerprint: await mcpTokenFingerprint(token),
    workspaceId: data?.workspaceId || null,
    projectId: data?.projectId ?? null,
    taskId: data?.taskId || null,
    agentSessionId: data?.agentSessionId ?? null,
    callbackGeneration: data?.callbackGeneration ?? null,
    ageSeconds: inspection.state === 'max_lifetime' ? Math.floor(inspection.ageSeconds) : null,
    supersededAt: inspection.state === 'superseded' ? inspection.supersession.supersededAt : null,
    action: 'rejected',
  });
}

/**
 * Reads an MCP token and applies the expiry checks of {@link validateMcpToken}, but leaves
 * the sliding-window refresh to the caller. A token that is missing, over its hard
 * lifetime, malformed or superseded authorizes nothing, and the refusal is logged.
 */
export async function readMcpToken(
  kv: KVNamespace,
  token: string,
  env?: McpTokenEnv
): Promise<McpTokenRead | null> {
  const inspection = await inspectMcpToken(kv, token, env);
  if (inspection.state === 'active') return inspection.read;
  // Logging must never turn a refusal into a 500.
  await logMcpTokenRefusal(token, inspection).catch(() => {});
  return null;
}

/**
 * Replace a token's record with a superseded marker naming its replacement. One write to
 * the same key, so there is never a moment when neither the token nor its marker exists.
 * The marker authorizes no tool call ({@link inspectMcpToken}); it lives for the replay
 * window and then expires.
 */
export async function markMcpTokenSuperseded(
  kv: KVNamespace,
  token: string,
  data: McpTokenData,
  supersession: McpTokenSupersession,
  windowSeconds: number
): Promise<void> {
  const marker: McpTokenData = { ...data, lastRefreshedAt: undefined, supersededBy: supersession };
  await kv.put(`${MCP_TOKEN_PREFIX}${token}`, JSON.stringify(marker), {
    // KV rejects an expirationTtl below 60 seconds.
    expirationTtl: Math.max(KV_MIN_EXPIRATION_TTL_SECONDS, Math.floor(windowSeconds)),
  });
}

/**
 * Record on a still-active token that a renewal issued `renewal.successorToken`. The token
 * keeps authorizing tool calls until its own hard lifetime; only the link is added. The
 * write also counts as a sliding refresh, so its TTL is capped at the remaining lifetime
 * exactly as {@link inspectMcpToken} caps it. Returns false when the token is too close to
 * its hard lifetime for KV to accept the write; the renewal still stands, it just cannot be
 * replayed or followed by revocation, and the old token dies within the minute.
 */
export async function recordMcpTokenRenewal(
  kv: KVNamespace,
  token: string,
  data: McpTokenData,
  renewal: McpTokenRenewal,
  env?: McpTokenEnv,
  nowMs = Date.now()
): Promise<boolean> {
  const hardExpiryMs = mcpTokenHardExpiryMs(data, env);
  if (hardExpiryMs === null) return false;
  const remainingSeconds = Math.floor((hardExpiryMs - nowMs) / 1000);
  const ttl = Math.min(getMcpTokenTTL(env), remainingSeconds);
  if (ttl < KV_MIN_EXPIRATION_TTL_SECONDS) return false;
  const updated: McpTokenData = {
    ...data,
    lastRefreshedAt: new Date(nowMs).toISOString(),
    renewedTo: renewal,
  };
  await kv.put(`${MCP_TOKEN_PREFIX}${token}`, JSON.stringify(updated), { expirationTtl: ttl });
  return true;
}

/**
 * Revoke an MCP token (e.g., when task completes or fails), together with any replacement
 * an exchange (`supersededBy`) or a renewal (`renewedTo`) issued for it, so revoking the
 * token a task was started with also ends the token its agent is using now. A renewed
 * token can later be exchanged too, so both links are followed. Deletes at most
 * {@link MAX_REVOCATION_RECORDS} records. Every token is still checked against its
 * workspace on each use (`mcp-token-lifecycle.ts`), which bounds a link this misses.
 */
export async function recordMcpTokenSuccessor(
  kv: KVNamespace,
  token: string,
  successorToken: string,
  successorHardExpiryMs: number | null,
  nowMs = Date.now()
): Promise<void> {
  if (successorHardExpiryMs === null) return;
  const ttl = Math.ceil((successorHardExpiryMs - nowMs) / 1000);
  // Under KV's minimum the successor dies within the minute anyway.
  if (ttl < KV_MIN_EXPIRATION_TTL_SECONDS) return;
  await kv.put(`${MCP_SUCCESSOR_PREFIX}${token}`, successorToken, { expirationTtl: ttl });
}

export async function revokeMcpToken(kv: KVNamespace, token: string): Promise<void> {
  const pending = [token];
  const seen = new Set<string>();
  while (pending.length > 0 && seen.size < MAX_REVOCATION_RECORDS) {
    const current = pending.shift() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    const key = `${MCP_TOKEN_PREFIX}${current}`;
    const linkKey = `${MCP_SUCCESSOR_PREFIX}${current}`;
    const [data, linked] = await Promise.all([
      kv.get<McpTokenData>(key, { type: 'json' }),
      kv.get(linkKey),
    ]);
    await Promise.all([kv.delete(key), kv.delete(linkKey)]);
    const links = [data?.supersededBy?.successorToken, data?.renewedTo?.successorToken, linked];
    for (const next of links) {
      if (next && !seen.has(next)) pending.push(next);
    }
  }
}
