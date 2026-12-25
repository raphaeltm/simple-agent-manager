/**
 * Per-query `staleTime` overrides for data that is more stable than the
 * QueryClient's 15 s default (`lib/query-client.ts`).
 *
 * Centralized and env-overridable for the same reason as `lib/poll-intervals.ts`:
 * constitution Principle XI bans hardcoded timeouts, and a `staleTime` literal
 * scattered across query-option modules is exactly the kind of value that drifts
 * apart between call sites.
 *
 * These are freshness windows, not cache lifetimes — `gcTime` still governs
 * eviction. Raising one trades staleness for fewer requests; it never risks showing
 * another user's data, because scope isolation is enforced by the query key.
 */

function resolveDurationMs(raw: string | undefined, fallback: number): number {
  const parsed = parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Agent catalog (`GET /api/agents`) — the set of installable agent types. Changes
 * only when the platform is redeployed.
 */
const DEFAULT_AGENT_CATALOG_STALE_TIME_MS = 300_000;
export const AGENT_CATALOG_STALE_TIME_MS = resolveDurationMs(
  import.meta.env.VITE_AGENT_CATALOG_STALE_TIME_MS,
  DEFAULT_AGENT_CATALOG_STALE_TIME_MS
);

/**
 * Provider catalog (`GET /api/providers/catalog`) — VM sizes, locations and prices
 * per cloud provider. Effectively static between deploys.
 */
const DEFAULT_PROVIDER_CATALOG_STALE_TIME_MS = 300_000;
export const PROVIDER_CATALOG_STALE_TIME_MS = resolveDurationMs(
  import.meta.env.VITE_PROVIDER_CATALOG_STALE_TIME_MS,
  DEFAULT_PROVIDER_CATALOG_STALE_TIME_MS
);

/**
 * Platform compute availability (`GET /api/trial-status`) — whether installation
 * platform compute is available to this user. Moves only when an admin changes the
 * platform cloud credential or AI proxy configuration.
 */
const DEFAULT_TRIAL_STATUS_STALE_TIME_MS = 60_000;
export const TRIAL_STATUS_STALE_TIME_MS = resolveDurationMs(
  import.meta.env.VITE_TRIAL_STATUS_STALE_TIME_MS,
  DEFAULT_TRIAL_STATUS_STALE_TIME_MS
);

/**
 * Cached slash-command registry (`GET /api/projects/:id/cached-commands`).
 * Commands change when an agent reports/persists a new set, and callers explicitly
 * refetch on session changes. Between those events this can stay fresh longer than
 * the app default.
 */
const DEFAULT_CACHED_COMMANDS_STALE_TIME_MS = 300_000;
export const CACHED_COMMANDS_STALE_TIME_MS = resolveDurationMs(
  import.meta.env.VITE_CACHED_COMMANDS_STALE_TIME_MS,
  DEFAULT_CACHED_COMMANDS_STALE_TIME_MS
);

/**
 * Report-issue availability (`GET /api/report-issue/config`) — a deployment-level
 * flag that every chat's tool rail reads. Changes only with deployment config.
 */
const DEFAULT_REPORT_ISSUE_CONFIG_STALE_TIME_MS = 300_000;
export const REPORT_ISSUE_CONFIG_STALE_TIME_MS = resolveDurationMs(
  import.meta.env.VITE_REPORT_ISSUE_CONFIG_STALE_TIME_MS,
  DEFAULT_REPORT_ISSUE_CONFIG_STALE_TIME_MS
);

/**
 * Project creation feature flags such as Cloudflare Artifacts availability. These
 * are deployment/config-level values, not per-keystroke user data.
 */
const DEFAULT_PROJECT_CREATE_CONFIG_STALE_TIME_MS = 300_000;
export const PROJECT_CREATE_CONFIG_STALE_TIME_MS = resolveDurationMs(
  import.meta.env.VITE_PROJECT_CREATE_CONFIG_STALE_TIME_MS,
  DEFAULT_PROJECT_CREATE_CONFIG_STALE_TIME_MS
);

/**
 * Insights · Flow (`GET /api/projects/:projectId/insights/flow`): counts over 7 to 90 days,
 * which move slowly. Past this the page refetches in the background without hiding the numbers.
 */
const DEFAULT_INSIGHTS_STALE_TIME_MS = 300_000;
export const INSIGHTS_STALE_TIME_MS = resolveDurationMs(
  import.meta.env.VITE_INSIGHTS_STALE_TIME_MS,
  DEFAULT_INSIGHTS_STALE_TIME_MS
);

/**
 * Platform capabilities (`GET /api/config/platform-capabilities`): which platform services the
 * installation has. They change only when the installation is reconfigured.
 */
const DEFAULT_PLATFORM_CAPABILITIES_STALE_TIME_MS = 300_000;
export const PLATFORM_CAPABILITIES_STALE_TIME_MS = resolveDurationMs(
  import.meta.env.VITE_PLATFORM_CAPABILITIES_STALE_TIME_MS,
  DEFAULT_PLATFORM_CAPABILITIES_STALE_TIME_MS
);

/**
 * Whether a file a person sent is still kept (`HEAD` on the chat attachment route). A kept file
 * stays kept for the life of its project, so paging back and forth in the viewer reuses the
 * answer instead of asking again for each file.
 */
const DEFAULT_SENT_ATTACHMENT_CHECK_STALE_TIME_MS = 60_000;
export const SENT_ATTACHMENT_CHECK_STALE_TIME_MS = resolveDurationMs(
  import.meta.env.VITE_SENT_ATTACHMENT_CHECK_STALE_TIME_MS,
  DEFAULT_SENT_ATTACHMENT_CHECK_STALE_TIME_MS
);
