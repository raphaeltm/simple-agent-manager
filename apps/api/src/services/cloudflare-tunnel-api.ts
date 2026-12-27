/**
 * Minimal Cloudflare API client for managed-node named tunnels and their CNAME records.
 *
 * Endpoints (developers.cloudflare.com/api, checked 2026-11-10):
 * - GET/POST   /accounts/{account}/cfd_tunnel                       list (name, is_deleted) / create
 * - GET        /accounts/{account}/cfd_tunnel/{id}/token            per-tunnel connector token
 * - PUT        /accounts/{account}/cfd_tunnel/{id}/configurations   remote ingress config
 * - DELETE     /accounts/{account}/cfd_tunnel/{id}/connections      drop every connector
 * - DELETE     /accounts/{account}/cfd_tunnel/{id}                  needs no active connections
 * - GET/POST/DELETE /zones/{zone}/dns_records                       CNAME to {id}.cfargotunnel.com
 *
 * Uses the control plane's CF_API_TOKEN only. The per-tunnel token returned by
 * {@link getTunnelToken} is a secret: it is never logged, persisted, or put in an error.
 * Error messages carry the HTTP status, Cloudflare error codes and a bounded message;
 * no request body that could contain a secret is ever sent.
 */
import * as v from 'valibot';

import type { Env } from '../env';
import { readResponseJson } from '../lib/runtime-validation';
import { CLOUDFLARE_API_BASE, DEFAULT_CF_API_TIMEOUT_MS, getDnsTTL } from './dns-core';
import { fetchWithTimeout, getTimeoutMs } from './fetch-timeout';
import { resolveNodeTunnelApiConfig } from './node-tunnel-config';

const ERROR_MESSAGE_MAX_LENGTH = 200;

/** The token permission tunnel transport needs, as the Cloudflare dashboard names it. */
export const TUNNEL_TOKEN_PERMISSION = 'Account → Cloudflare One Connector: cloudflared → Edit';

/**
 * A tunnel id that never exists: the permission probe asks for this tunnel's connector token.
 * Tunnel ids are random v4 UUIDs, so this one is reserved by construction, not by policy.
 */
export const TUNNEL_PERMISSION_PROBE_ID = '00000000-0000-4000-8000-000000000000';

export type CloudflareTunnelEnv = Env;

export interface CloudflareCallOptions {
  /** Per-request timeout override (background cleanup uses a shorter budget). */
  timeoutMs?: number;
  /** Idempotent attempt override; cleanup uses one attempt and its durable retry schedule. */
  attempts?: number;
  signal?: AbortSignal;
}

function tunnelApiErrorMessage(
  operation: string,
  status: number | undefined,
  codes: number[],
  detail: string
): string {
  const parts = [`Cloudflare ${operation} failed`];
  if (status !== undefined) parts.push(`: HTTP ${status}`);
  if (codes.length) parts.push(` codes=[${codes.join(',')}]`);
  if (detail) parts.push(` ${detail}`);
  if (status === 401 || status === 403) {
    parts.push(
      `. The installation's Cloudflare API token needs ${TUNNEL_TOKEN_PERMISSION} and Zone → DNS → Edit for tunnel transport`
    );
  }
  return parts.join('');
}

export class CloudflareTunnelApiError extends Error {
  override name = 'CloudflareTunnelApiError';
  constructor(
    readonly operation: string,
    /** Undefined when no HTTP response arrived (timeout, network). */
    readonly status: number | undefined,
    readonly codes: number[],
    detail: string
  ) {
    super(tunnelApiErrorMessage(operation, status, codes, detail));
  }

  /** Cloudflare refused the token itself or the permission the request needs. */
  get permissionDenied(): boolean {
    return this.status === 401 || this.status === 403;
  }

  /** True when retrying the same idempotent request could succeed. */
  get transient(): boolean {
    return this.status === undefined || this.status === 429 || this.status >= 500;
  }

  get notFound(): boolean {
    return this.status === 404;
  }
}

const envelopeSchema = v.object({
  success: v.optional(v.boolean()),
  errors: v.optional(
    v.array(v.object({ code: v.optional(v.unknown()), message: v.optional(v.unknown()) }))
  ),
  result: v.optional(v.unknown()),
});

const tunnelSchema = v.object({
  id: v.string(),
  name: v.string(),
  deleted_at: v.optional(v.nullable(v.string())),
});
export type CloudflareTunnel = v.InferOutput<typeof tunnelSchema>;

const dnsRecordSchema = v.object({
  id: v.string(),
  name: v.string(),
  type: v.string(),
  content: v.optional(v.string()),
  proxied: v.optional(v.boolean()),
});
export type CloudflareDnsRecord = v.InferOutput<typeof dnsRecordSchema>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function boundedMessage(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, ERROR_MESSAGE_MAX_LENGTH) : '';
}

async function readEnvelope(response: Response, operation: string) {
  try {
    return await readResponseJson(response, envelopeSchema, `cloudflare.tunnel.${operation}`);
  } catch {
    return null;
  }
}

/**
 * One Cloudflare API request. Idempotent methods retry transient failures a bounded number
 * of times; POST never retries, because a lost create response is resolved by the caller
 * re-reading the resource by its deterministic name (rule 75).
 */
async function cloudflareRequest(
  env: CloudflareTunnelEnv,
  operation: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body: unknown,
  options: CloudflareCallOptions = {}
): Promise<unknown> {
  const retry = await resolveNodeTunnelApiConfig(env);
  const attempts = method === 'POST' ? 1 : Math.max(1, options.attempts ?? retry.attempts);
  const timeoutMs =
    options.timeoutMs ?? getTimeoutMs(env.CF_API_TIMEOUT_MS, DEFAULT_CF_API_TIMEOUT_MS);
  let lastError: CloudflareTunnelApiError | null = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (options.signal?.aborted) throw options.signal.reason;
    let response: Response;
    try {
      response = await fetchWithTimeout(
        `${CLOUDFLARE_API_BASE}${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${env.CF_API_TOKEN}`,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        timeoutMs,
        options.signal
      );
    } catch (err) {
      if (options.signal?.aborted) throw err;
      lastError = new CloudflareTunnelApiError(
        operation,
        undefined,
        [],
        boundedMessage(err instanceof Error ? err.message : String(err))
      );
      if (attempt < attempts) await sleep(retry.retryDelayMs * attempt);
      continue;
    }
    const envelope = await readEnvelope(response, operation);
    // A body read cut short by caller cancellation must surface as that cancellation.
    if (options.signal?.aborted) throw options.signal.reason;
    if (response.ok && envelope && envelope.success !== false) return envelope.result;
    const codes = (envelope?.errors ?? [])
      .map((error) => error.code)
      .filter((code): code is number => typeof code === 'number');
    lastError = new CloudflareTunnelApiError(
      operation,
      response.status,
      codes,
      boundedMessage(envelope?.errors?.[0]?.message)
    );
    if (!lastError.transient || attempt >= attempts) throw lastError;
    await sleep(retry.retryDelayMs * attempt);
  }
  throw lastError ?? new CloudflareTunnelApiError(operation, undefined, [], '');
}

function parse<T>(schema: v.GenericSchema<unknown, T>, value: unknown, operation: string): T {
  const parsed = v.safeParse(schema, value);
  if (!parsed.success) {
    throw new CloudflareTunnelApiError(operation, 200, [], 'unexpected response shape');
  }
  return parsed.output;
}

const accountPath = (env: CloudflareTunnelEnv) => `/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel`;

/** Live (not deleted) tunnels whose name is exactly `name`. Provider filtering is re-checked. */
export async function listTunnelsByExactName(
  env: CloudflareTunnelEnv,
  name: string,
  options?: CloudflareCallOptions
): Promise<CloudflareTunnel[]> {
  const result = await cloudflareRequest(
    env,
    'tunnel.list',
    'GET',
    `${accountPath(env)}?name=${encodeURIComponent(name)}&is_deleted=false&per_page=50`,
    undefined,
    options
  );
  return parse(v.array(tunnelSchema), result, 'tunnel.list').filter(
    (tunnel) => tunnel.name === name && !tunnel.deleted_at
  );
}

/**
 * Cloudflare's "could not route" code: the URL did not reach an API endpoint (for example a
 * malformed account path), so a 404 carrying it says nothing about the tunnel permission.
 */
const CLOUDFLARE_ROUTE_NOT_FOUND_CODE = 7003;

export type TunnelPermissionProbe =
  | { verdict: 'granted'; status: number; codes: number[] }
  | { verdict: 'refused'; error: CloudflareTunnelApiError }
  | { verdict: 'inconclusive'; error: unknown };

/**
 * Whether the installation's token may create and run tunnels, asked without creating anything.
 * Cloudflare accepts only Write permissions (`Cloudflare One Connector: cloudflared Write` and
 * its aliases) for the connector-token endpoint, so asking for the token of a tunnel that cannot
 * exist answers 404 when the permission is held and 401/403 when it is not. The list endpoint is
 * not used because a read-only token passes it and then fails to create.
 *
 * Only those two answers decide, and only when Cloudflare itself gave them: each must carry a
 * Cloudflare error code, so a bare 401/403/404 from an intermediary (an edge block page, an HTML
 * error) cannot move a VM to a public address or count as permission, and a routing 404 (7003)
 * is not a tunnel lookup at all. A timeout, a 5xx, a 429 or any other answer is inconclusive and
 * must never be read as either verdict. A 200 (impossible for the reserved id) would carry a
 * connector token: the result is discarded, never logged or kept.
 */
export async function probeTunnelWritePermission(
  env: CloudflareTunnelEnv,
  options?: CloudflareCallOptions
): Promise<TunnelPermissionProbe> {
  try {
    await cloudflareRequest(
      env,
      'tunnel.permission_probe',
      'GET',
      `${accountPath(env)}/${TUNNEL_PERMISSION_PROBE_ID}/token`,
      undefined,
      options
    );
    return { verdict: 'granted', status: 200, codes: [] };
  } catch (error) {
    if (error instanceof CloudflareTunnelApiError && error.codes.length > 0) {
      if (error.notFound && !error.codes.includes(CLOUDFLARE_ROUTE_NOT_FOUND_CODE)) {
        return { verdict: 'granted', status: 404, codes: error.codes };
      }
      if (error.permissionDenied) return { verdict: 'refused', error };
    }
    return { verdict: 'inconclusive', error };
  }
}

/** Create a remotely configured named tunnel. Never retried here; see {@link cloudflareRequest}. */
export async function createRemoteTunnel(
  env: CloudflareTunnelEnv,
  name: string,
  options?: CloudflareCallOptions
): Promise<CloudflareTunnel> {
  const result = await cloudflareRequest(
    env,
    'tunnel.create',
    'POST',
    accountPath(env),
    { name, config_src: 'cloudflare' },
    options
  );
  return parse(tunnelSchema, result, 'tunnel.create');
}

/** The connector run token. SECRET: callers must not log or persist it. */
export async function getTunnelToken(
  env: CloudflareTunnelEnv,
  tunnelId: string,
  options?: CloudflareCallOptions
): Promise<string> {
  const result = await cloudflareRequest(
    env,
    'tunnel.token',
    'GET',
    `${accountPath(env)}/${tunnelId}/token`,
    undefined,
    options
  );
  if (typeof result !== 'string' || result.length === 0) {
    throw new CloudflareTunnelApiError('tunnel.token', 200, [], 'empty token');
  }
  return result;
}

export interface TunnelIngressRule {
  hostname?: string;
  service: string;
}

export async function putTunnelIngress(
  env: CloudflareTunnelEnv,
  tunnelId: string,
  ingress: TunnelIngressRule[],
  options?: CloudflareCallOptions
): Promise<void> {
  await cloudflareRequest(
    env,
    'tunnel.configure',
    'PUT',
    `${accountPath(env)}/${tunnelId}/configurations`,
    { config: { ingress } },
    options
  );
}

/** Remove every connector, then the tunnel. A tunnel that is already gone counts as deleted. */
export async function deleteTunnel(
  env: CloudflareTunnelEnv,
  tunnelId: string,
  options?: CloudflareCallOptions
): Promise<void> {
  try {
    await cloudflareRequest(
      env,
      'tunnel.connections_delete',
      'DELETE',
      `${accountPath(env)}/${tunnelId}/connections`,
      undefined,
      options
    );
    await cloudflareRequest(
      env,
      'tunnel.delete',
      'DELETE',
      `${accountPath(env)}/${tunnelId}`,
      undefined,
      options
    );
  } catch (err) {
    if (err instanceof CloudflareTunnelApiError && err.notFound) return;
    throw err;
  }
}

const zonePath = (env: CloudflareTunnelEnv) => `/zones/${env.CF_ZONE_ID}/dns_records`;

/** Every record (any type) whose name is exactly `hostname`. */
export async function listDnsRecordsByName(
  env: CloudflareTunnelEnv,
  hostname: string,
  options?: CloudflareCallOptions
): Promise<CloudflareDnsRecord[]> {
  const result = await cloudflareRequest(
    env,
    'dns.list',
    'GET',
    `${zonePath(env)}?name=${encodeURIComponent(hostname)}&per_page=50`,
    undefined,
    options
  );
  return parse(v.array(dnsRecordSchema), result, 'dns.list').filter(
    (record) => record.name === hostname
  );
}

export async function getDnsRecord(
  env: CloudflareTunnelEnv,
  recordId: string,
  options?: CloudflareCallOptions
): Promise<CloudflareDnsRecord | null> {
  try {
    const result = await cloudflareRequest(
      env,
      'dns.get',
      'GET',
      `${zonePath(env)}/${recordId}`,
      undefined,
      options
    );
    return parse(dnsRecordSchema, result, 'dns.get');
  } catch (err) {
    if (err instanceof CloudflareTunnelApiError && err.notFound) return null;
    throw err;
  }
}

export async function createProxiedTunnelCname(
  env: CloudflareTunnelEnv,
  hostname: string,
  target: string,
  comment: string,
  options?: CloudflareCallOptions
): Promise<CloudflareDnsRecord> {
  const result = await cloudflareRequest(
    env,
    'dns.create',
    'POST',
    zonePath(env),
    { type: 'CNAME', name: hostname, content: target, proxied: true, ttl: getDnsTTL(env), comment },
    options
  );
  return parse(dnsRecordSchema, result, 'dns.create');
}

export async function deleteDnsRecordById(
  env: CloudflareTunnelEnv,
  recordId: string,
  options?: CloudflareCallOptions
): Promise<void> {
  try {
    await cloudflareRequest(
      env,
      'dns.delete',
      'DELETE',
      `${zonePath(env)}/${recordId}`,
      undefined,
      options
    );
  } catch (err) {
    if (err instanceof CloudflareTunnelApiError && err.notFound) return;
    throw err;
  }
}

/** The CNAME target Cloudflare routes to a named tunnel. */
export function tunnelCnameTarget(tunnelId: string): string {
  return `${tunnelId}.cfargotunnel.com`;
}
