import {
  getGatewayDirectMonthlySpendUsd,
  getLocalMonthlyAiCostUsd,
  getLocalUsageBreakdown,
  hasLocalAiCostMetering,
  isMonthlyCostCapAvailable,
  resolveAiGatewayId,
} from '@simple-agent-manager/ai-proxy';
import type {
  UserAiBudgetResponse,
  UserAiUsageResponse,
  UserQuotaStatusResponse,
} from '@simple-agent-manager/shared';
import { DEFAULT_AI_USAGE_ALERT_THRESHOLD_PERCENT } from '@simple-agent-manager/shared';
import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { readRequestJsonRecord } from '../lib/runtime-validation';
import { getUserId, requireApproved, requireAuth } from '../middleware/auth';
import {
  aggregateByDay,
  aggregateByModel,
  aggregateByProvider,
  getGatewayPeriodBounds,
  getPeriodLabel,
  iterateGatewayLogs,
  parseGatewayPeriod,
  type UsageByDay,
  type UsageByModel,
  type UsageByProvider,
} from '../services/ai-gateway-logs';
import {
  deleteUserBudgetSettings,
  effectiveMonthlyCostCapUsd,
  getAdminAiAllowance,
  getProviderUsage,
  getTokenUsage,
  getUserBudgetSettings,
  resolveEffectiveLimits,
  resolveMonthlyCostCeilingUsd,
  saveUserBudgetSettings,
  validateBudgetUpdate,
} from '../services/ai-token-budget';
import { checkQuotaForUser, userHasOwnCloudCredentials } from '../services/compute-quotas';
import { getCurrentPeriodBounds } from '../services/compute-usage';
import { getUserNodeUsageSummary } from '../services/node-usage';

const usageRoutes = new Hono<{ Bindings: Env }>();

/** GET /api/usage/compute — current user's compute usage summary. */
usageRoutes.get('/compute', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);
  const db = drizzle(c.env.DATABASE, { schema });

  const { period, activeSessions } = await getUserNodeUsageSummary(db, userId);

  return c.json({
    currentPeriod: period,
    activeSessions,
  });
});

/** GET /api/usage/quota — current user's quota status. */
usageRoutes.get('/quota', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);
  const db = drizzle(c.env.DATABASE, { schema });

  const [quotaCheck, byocExempt] = await Promise.all([
    checkQuotaForUser(db, userId),
    userHasOwnCloudCredentials(db, userId),
  ]);

  const { start, end } = getCurrentPeriodBounds();

  const response: UserQuotaStatusResponse = {
    monthlyVcpuHoursLimit: quotaCheck.limit,
    source: quotaCheck.source,
    currentUsage: quotaCheck.used,
    remaining: quotaCheck.remaining,
    periodStart: start,
    periodEnd: end,
    byocExempt,
  };

  return c.json(response);
});

/**
 * GET /api/usage/ai — current user's SAM-managed AI Gateway LLM usage.
 *
 * Queries Cloudflare AI Gateway logs, filters by the authenticated user's
 * metadata.userId, and aggregates by model and day.
 *
 * Query params: ?period=current-month|7d|30d|90d (default: current-month)
 *
 * Combines AI Gateway logs with local proxy provider meters for direct
 * alternative-provider passthrough requests.
 */
usageRoutes.get('/ai', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);
  const period = parseGatewayPeriod(c.req.query('period'));
  const periodBounds = getGatewayPeriodBounds(period);

  const gatewayId = resolveAiGatewayId(c.env);
  if (!gatewayId) {
    const providerMap = new Map<string, UsageByProvider>();
    const localProviderUsage = await getProviderUsage(
      c.env.KV,
      userId,
      new Date(periodBounds.startDate),
      c.env
    );
    let totalRequests = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;
    for (const entry of localProviderUsage) {
      mergeLocalProviderUsage(providerMap, entry);
      totalRequests += entry.requests;
      totalInputTokens += entry.inputTokens;
      totalOutputTokens += entry.outputTokens;
      totalCostUsd += entry.estimatedCostUsd;
    }

    // Gateway not configured: SAM's own records, not an error.
    const breakdown = await readLocalBreakdown(c.env, userId, new Date(periodBounds.startDate));
    return c.json({
      totalCostUsd,
      totalRequests,
      totalInputTokens,
      totalOutputTokens,
      cachedRequests: 0,
      errorRequests: 0,
      byModel: breakdown.byModel,
      byProvider: Array.from(providerMap.values()).sort((a, b) => b.totalTokens - a.totalTokens),
      byDay: breakdown.byDay,
      period,
      periodLabel: getPeriodLabel(period),
    } satisfies UserAiUsageResponse);
  }

  const modelMap = new Map<string, UsageByModel>();
  const providerMap = new Map<string, UsageByProvider>();
  const dayMap = new Map<string, UsageByDay>();
  let totalCostUsd = 0;
  let totalRequests = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let cachedRequests = 0;
  let errorRequests = 0;

  try {
    await iterateGatewayLogs(c.env, gatewayId, periodBounds.startDate, (entry) => {
      // User isolation: only include entries with matching userId metadata
      if (entry.metadata?.userId !== userId) return;

      const tokensIn = entry.tokens_in || 0;
      const tokensOut = entry.tokens_out || 0;
      const cost = entry.cost || 0;

      totalRequests++;
      totalInputTokens += tokensIn;
      totalOutputTokens += tokensOut;
      totalCostUsd += cost;

      if (entry.cached) cachedRequests++;
      if (!entry.success) errorRequests++;

      aggregateByModel(modelMap, entry);
      aggregateByProvider(providerMap, entry);
      aggregateByDay(dayMap, entry);
    });
  } catch (err) {
    log.error('usage.ai_gateway_error', {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
    // Return empty rather than error for non-admin users
    return c.json({
      totalCostUsd: 0,
      totalRequests: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      cachedRequests: 0,
      errorRequests: 0,
      byModel: [],
      byProvider: [],
      byDay: [],
      period,
      periodLabel: getPeriodLabel(period),
    } satisfies UserAiUsageResponse);
  }

  const localProviderUsage = await getProviderUsage(
    c.env.KV,
    userId,
    new Date(periodBounds.startDate),
    c.env
  );
  for (const recorded of localProviderUsage) {
    // Provider meters retain budget accounting for Gateway calls. Add only their direct subset:
    // a direct call may use the very same provider and model as a Gateway-routed request.
    const gateway = recorded.gatewayUsage;
    const entry = {
      ...recorded,
      requests: recorded.requests - (gateway?.requests ?? 0),
      inputTokens: recorded.inputTokens - (gateway?.inputTokens ?? 0),
      outputTokens: recorded.outputTokens - (gateway?.outputTokens ?? 0),
      estimatedCostUsd: recorded.estimatedCostUsd - (gateway?.estimatedCostUsd ?? 0),
    };
    if (entry.requests === 0) continue;
    mergeLocalProviderUsage(providerMap, entry);
    totalRequests += entry.requests;
    totalInputTokens += entry.inputTokens;
    totalOutputTokens += entry.outputTokens;
    totalCostUsd += entry.estimatedCostUsd;
  }
  // On a gateway install SAM records per-model rows only for calls that bypassed the gateway
  // (platform-funded passthrough), so they are in no gateway log and add to the breakdowns.
  const local = await readLocalBreakdown(c.env, userId, new Date(periodBounds.startDate));
  for (const row of local.byModel) mergeModelRow(modelMap, row);
  for (const row of local.byDay) mergeDayRow(dayMap, row);

  const response: UserAiUsageResponse = {
    totalCostUsd,
    totalRequests,
    totalInputTokens,
    totalOutputTokens,
    cachedRequests,
    errorRequests,
    byModel: Array.from(modelMap.values()).sort((a, b) => b.costUsd - a.costUsd),
    byProvider: Array.from(providerMap.values()).sort(
      (a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
    ),
    byDay: Array.from(dayMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
    period,
    periodLabel: getPeriodLabel(period),
  };

  return c.json(response);
});

/** SAM's per-model rows; a failed read degrades to empty breakdowns, never a failed page. */
function readLocalBreakdown(
  env: Env,
  userId: string,
  start: Date
): Promise<{ byModel: UsageByModel[]; byDay: UsageByDay[] }> {
  return getLocalUsageBreakdown(env, userId, start).catch((err: unknown) => {
    log.warn('usage.local_breakdown_failed', {
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { byModel: [], byDay: [] };
  });
}

function mergeModelRow(map: Map<string, UsageByModel>, row: UsageByModel): void {
  const existing = map.get(row.model);
  if (!existing) return void map.set(row.model, { ...row });
  existing.requests += row.requests;
  existing.inputTokens += row.inputTokens;
  existing.outputTokens += row.outputTokens;
  existing.totalTokens += row.totalTokens;
  existing.costUsd += row.costUsd;
  existing.cachedRequests += row.cachedRequests;
  existing.errorRequests += row.errorRequests;
}

function mergeDayRow(map: Map<string, UsageByDay>, row: UsageByDay): void {
  const existing = map.get(row.date);
  if (!existing) return void map.set(row.date, { ...row });
  existing.requests += row.requests;
  existing.inputTokens += row.inputTokens;
  existing.outputTokens += row.outputTokens;
  existing.costUsd += row.costUsd;
}

function mergeLocalProviderUsage(
  map: Map<string, UsageByProvider>,
  entry: Awaited<ReturnType<typeof getProviderUsage>>[number]
): void {
  const key = `${entry.providerId}:${entry.dialect}`;
  const existing = map.get(key);
  if (existing) {
    existing.requests += entry.requests;
    existing.inputTokens += entry.inputTokens;
    existing.outputTokens += entry.outputTokens;
    existing.totalTokens += entry.inputTokens + entry.outputTokens;
    existing.costUsd += entry.estimatedCostUsd;
    existing.costSource = existing.costSource === 'unavailable' ? 'unavailable' : 'mixed';
    return;
  }

  map.set(key, {
    providerId: entry.providerId,
    providerName: entry.providerName,
    dialect: entry.dialect,
    requests: entry.requests,
    inputTokens: entry.inputTokens,
    outputTokens: entry.outputTokens,
    totalTokens: entry.inputTokens + entry.outputTokens,
    costUsd: entry.estimatedCostUsd,
    costSource: 'unavailable',
    cachedRequests: 0,
    errorRequests: 0,
  });
}

// =============================================================================
// Budget Settings
// =============================================================================

/**
 * GET /api/usage/ai/budget — current user's budget settings + utilization.
 */
usageRoutes.get('/ai/budget', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);

  const [userSettings, dailyUsage, ceilingUsd] = await Promise.all([
    getUserBudgetSettings(c.env.KV, userId),
    getTokenUsage(c.env.KV, userId, c.env),
    resolveMonthlyCostCeilingUsd(c.env),
  ]);

  const effectiveLimits = resolveEffectiveLimits(userSettings, c.env);

  // Get current month cost from AI Gateway (reuse the same aggregation)
  let monthCostUsd = hasLocalAiCostMetering(c.env)
    ? await getLocalMonthlyAiCostUsd(c.env.KV, userId, c.env)
    : 0;
  const gatewayId = resolveAiGatewayId(c.env);
  if (gatewayId) {
    const periodBounds = getGatewayPeriodBounds('current-month');
    // Passthrough calls bypass the gateway; the cap adds their priced total, so the page does too.
    monthCostUsd += await getGatewayDirectMonthlySpendUsd(c.env, userId);
    try {
      await iterateGatewayLogs(c.env, gatewayId, periodBounds.startDate, (entry) => {
        if (entry.metadata?.userId !== userId) return;
        monthCostUsd += entry.cost || 0;
      });
    } catch (err) {
      log.error('usage.budget_gateway_error', {
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const settings = userSettings ?? {
    dailyInputTokenLimit: null,
    dailyOutputTokenLimit: null,
    monthlyCostCapUsd: null,
    alertThresholdPercent: DEFAULT_AI_USAGE_ALERT_THRESHOLD_PERCENT,
  };

  const dailyInputPercent =
    effectiveLimits.dailyInputTokenLimit > 0
      ? Math.min(100, (dailyUsage.inputTokens / effectiveLimits.dailyInputTokenLimit) * 100)
      : 0;
  const dailyOutputPercent =
    effectiveLimits.dailyOutputTokenLimit > 0
      ? Math.min(100, (dailyUsage.outputTokens / effectiveLimits.dailyOutputTokenLimit) * 100)
      : 0;
  // The same cap the gate enforces (checkMonthlyCostCap); a gateway without the account API
  // cannot price spend, so there the cap has no utilization.
  const capAvailable = isMonthlyCostCapAvailable(c.env);
  const effectiveCapUsd = capAvailable
    ? effectiveMonthlyCostCapUsd(settings.monthlyCostCapUsd, ceilingUsd)
    : null;
  const monthlyCostPercent =
    effectiveCapUsd !== null ? Math.min(100, (monthCostUsd / effectiveCapUsd) * 100) : null;

  const exceeded =
    dailyInputPercent >= 100 ||
    dailyOutputPercent >= 100 ||
    (monthlyCostPercent !== null && monthlyCostPercent >= 100);

  const response: UserAiBudgetResponse = {
    settings,
    isCustom: userSettings !== null,
    dailyUsage: {
      inputTokens: dailyUsage.inputTokens,
      outputTokens: dailyUsage.outputTokens,
    },
    effectiveLimits,
    monthCostUsd,
    monthlyCostCap: { available: capAvailable, ceilingUsd, effectiveCapUsd },
    utilization: {
      dailyInputPercent: Math.round(dailyInputPercent * 10) / 10,
      dailyOutputPercent: Math.round(dailyOutputPercent * 10) / 10,
      monthlyCostPercent:
        monthlyCostPercent !== null ? Math.round(monthlyCostPercent * 10) / 10 : null,
    },
    exceeded,
  };

  return c.json(response);
});

/**
 * PUT /api/usage/ai/budget — update user's budget settings.
 */
usageRoutes.put('/ai/budget', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);

  let body: Record<string, unknown>;
  try {
    body = await readRequestJsonRecord(c.req.raw, 'usage.ai.budget');
  } catch {
    return c.json({ error: 'INVALID_JSON', message: 'Invalid JSON body' }, 400);
  }

  // Admin allowance (per user) and installation ceiling bound what the user may set.
  const [adminAllowance, ceilingUsd] = await Promise.all([
    getAdminAiAllowance(c.env.KV, userId),
    resolveMonthlyCostCeilingUsd(c.env),
  ]);

  let settings;
  try {
    settings = validateBudgetUpdate(body, c.env, adminAllowance, ceilingUsd);
  } catch (err) {
    return c.json(
      { error: 'VALIDATION_ERROR', message: err instanceof Error ? err.message : String(err) },
      400
    );
  }

  await saveUserBudgetSettings(c.env.KV, userId, settings);

  log.info('usage.budget_updated', {
    userId,
    dailyInputTokenLimit: settings.dailyInputTokenLimit,
    dailyOutputTokenLimit: settings.dailyOutputTokenLimit,
    monthlyCostCapUsd: settings.monthlyCostCapUsd,
    alertThresholdPercent: settings.alertThresholdPercent,
  });

  return c.json({ success: true, settings });
});

/**
 * DELETE /api/usage/ai/budget — reset user's budget settings to platform defaults.
 */
usageRoutes.delete('/ai/budget', requireAuth(), requireApproved(), async (c) => {
  const userId = getUserId(c);

  await deleteUserBudgetSettings(c.env.KV, userId);

  log.info('usage.budget_reset', { userId });

  return c.json({ success: true });
});

export { usageRoutes };
