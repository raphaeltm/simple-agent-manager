// The owner's trust setting for SAM agents (workload identity, agent-api.ts).
//
// The same shape and strictness as the SAM API's AGENT_SIGN_IN_TRUST
// (apps/api/src/services/agent-sign-in/config.ts), minus sign-in targets: an issuer, the source
// projects (and optionally users and agent profiles) it may vouch for, and bounded limits.
//
// It lives in the coordinator's storage and is written only by `/agent-trust`, an owner route
// behind the recovery-credential session and the same-origin check (coordinator.ts). No agent
// route writes it. Absent, empty or malformed means off; unknown keys are malformed, so a typo can
// never loosen trust. The audience is not part of the JSON: it is the service origin the owner
// saved the setting from, recorded beside it.
import * as v from 'valibot';

import type { ServiceContext } from './types';

const KEY = 'agentTrust';
/** The largest trust JSON the owner may save, in characters. */
export const TRUST_MAX_LENGTH = 8192;

export const DEFAULT_AGENT_MAX_CALLS_PER_HOUR = 240;
export const MAX_AGENT_MAX_CALLS_PER_HOUR = 10000;
export const DEFAULT_AGENT_MAX_ATTEMPTS_PER_IP_PER_HOUR = 600;
export const MAX_AGENT_MAX_ATTEMPTS_PER_IP_PER_HOUR = 100000;
export const DEFAULT_JWKS_CACHE_SECONDS = 600;
export const DEFAULT_JWKS_TIMEOUT_SECONDS = 5;
export const DEFAULT_CLOCK_TOLERANCE_SECONDS = 30;

const Id = v.pipe(v.string(), v.trim(), v.nonEmpty(), v.maxLength(256));
const integerIn = (min: number, max: number) =>
  v.pipe(v.number(), v.integer(), v.minValue(min), v.maxValue(max));

const IssuerSchema = v.pipe(
  v.string(),
  v.check((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        !url.port &&
        // Exact, canonical form: the token's `iss` is compared byte for byte.
        url.href === value &&
        !value.endsWith('/') &&
        publicHostname(url.hostname)
      );
    } catch {
      return false;
    }
  }, 'issuer must be a canonical https URL on a public host, without a trailing slash, port, query or fragment')
);

const TrustSchema = v.strictObject({
  issuer: IssuerSchema,
  allowedSources: v.pipe(
    v.array(
      v.strictObject({
        projectId: Id,
        /** Optional: only this user's agents in the project. */
        userId: v.optional(Id),
        /** Optional: only this agent profile (the token's agent_profile_id). */
        agentProfileId: v.optional(Id),
      })
    ),
    v.minLength(1),
    v.maxLength(50)
  ),
  maxCallsPerHour: v.optional(
    integerIn(1, MAX_AGENT_MAX_CALLS_PER_HOUR),
    DEFAULT_AGENT_MAX_CALLS_PER_HOUR
  ),
  maxAttemptsPerIpPerHour: v.optional(
    integerIn(1, MAX_AGENT_MAX_ATTEMPTS_PER_IP_PER_HOUR),
    DEFAULT_AGENT_MAX_ATTEMPTS_PER_IP_PER_HOUR
  ),
  jwksCacheSeconds: v.optional(integerIn(30, 3600), DEFAULT_JWKS_CACHE_SECONDS),
  jwksTimeoutSeconds: v.optional(integerIn(1, 30), DEFAULT_JWKS_TIMEOUT_SECONDS),
  clockToleranceSeconds: v.optional(integerIn(0, 300), DEFAULT_CLOCK_TOLERANCE_SECONDS),
});

export type AgentTrust = v.InferOutput<typeof TrustSchema>;

/** What storage holds: the owner's text exactly as saved, and the audience it was saved for. */
export interface StoredAgentTrust {
  raw: string;
  audience: string;
  savedAt: number;
}
export interface ActiveAgentTrust {
  trust: AgentTrust;
  audience: string;
  savedAt: number;
}

/**
 * Hostnames a Worker must never be pointed at for keys: IP literals, localhost and single-label
 * names. Cloudflare's network already refuses private addresses to Workers; this keeps the
 * setting itself honest.
 */
function publicHostname(host: string): boolean {
  if (!host.includes('.') || host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.startsWith('[') || /^[0-9.]+$/.test(host)) return false;
  return true;
}

export type TrustParse = { ok: true; trust: AgentTrust } | { ok: false; problems: string[] };

/** Parses owner text. Problems name paths and kinds only, never the submitted values. */
export function parseAgentTrust(raw: string): TrustParse {
  if (raw.length > TRUST_MAX_LENGTH)
    return { ok: false, problems: [`longer than ${TRUST_MAX_LENGTH} characters`] };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, problems: ['not valid JSON'] };
  }
  const result = v.safeParse(TrustSchema, value);
  if (result.success) return { ok: true, trust: result.output };
  return {
    ok: false,
    problems: result.issues.slice(0, 5).map((issue) => {
      const path = v.getDotPath(issue) || 'the setting';
      if (issue.type === 'strict_object' && issue.input !== undefined)
        return `${path}: unknown key`;
      return `${path}: ${issue.message.startsWith('issuer') ? issue.message : 'invalid ' + issue.type}`;
    }),
  };
}

/** The active trust, or null when agents are not trusted. Never throws. */
export async function activeAgentTrust(service: ServiceContext): Promise<ActiveAgentTrust | null> {
  const stored = await service.state.storage.get<StoredAgentTrust>(KEY);
  if (!stored || typeof stored.raw !== 'string' || !stored.raw.trim()) return null;
  if (typeof stored.audience !== 'string' || !stored.audience.startsWith('https://')) return null;
  const parsed = parseAgentTrust(stored.raw);
  return parsed.ok
    ? { trust: parsed.trust, audience: stored.audience, savedAt: stored.savedAt }
    : null;
}

export async function storedAgentTrust(
  service: ServiceContext
): Promise<StoredAgentTrust | undefined> {
  return service.state.storage.get<StoredAgentTrust>(KEY);
}

/**
 * Saves (or, for empty text, removes) the trust setting. Called only by the owner route.
 * Returns the problems that kept it from being saved; the stored setting is then unchanged.
 */
export async function saveAgentTrust(
  service: ServiceContext,
  raw: string,
  audience: string
): Promise<string[]> {
  const text = raw.trim();
  if (!text) {
    await service.state.storage.delete(KEY);
    return [];
  }
  const parsed = parseAgentTrust(text);
  if (!parsed.ok) return parsed.problems;
  await service.state.storage.put(KEY, { raw: text, audience, savedAt: Date.now() });
  return [];
}

export function isAllowedSource(
  trust: AgentTrust,
  source: { projectId: string; userId: string; agentProfileId: string | null }
): boolean {
  return trust.allowedSources.some(
    (allowed) =>
      allowed.projectId === source.projectId &&
      (allowed.userId === undefined || allowed.userId === source.userId) &&
      (allowed.agentProfileId === undefined || allowed.agentProfileId === source.agentProfileId)
  );
}
