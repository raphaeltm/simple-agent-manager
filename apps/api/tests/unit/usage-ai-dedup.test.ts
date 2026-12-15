/** Real endpoint + real provider/token counter over SQLite; only auth and Gateway API are faked. */
import {
  attachTokenUsageAccounting,
  getProviderUsage,
  incrementProviderUsage,
} from '@simple-agent-manager/ai-proxy';
import { PLATFORM_AI_MODELS } from '@simple-agent-manager/shared';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const gateway = vi.hoisted(() => ({ logs: [] as Record<string, unknown>[] }));
vi.mock('../../src/middleware/auth', () => ({
  requireAuth: () => async (_c: unknown, next: () => Promise<void>) => next(),
  requireApproved: () => async (_c: unknown, next: () => Promise<void>) => next(),
  getUserId: () => 'user',
}));
vi.mock('../../src/services/ai-gateway-logs', async () => ({
  ...(await vi.importActual('../../src/services/ai-gateway-logs')),
  iterateGatewayLogs: async (
    _env: unknown,
    _id: string,
    _start: string,
    visit: (entry: unknown) => void
  ) => {
    gateway.logs.forEach(visit);
  },
}));

import { AiTokenBudgetCounter } from '../../src/durable-objects/ai-token-budget-counter';
import { recordOperatorStepUsage } from '../../src/durable-objects/sam-session/operator/model';
import type { Env } from '../../src/env';
import { usageRoutes } from '../../src/routes/usage';
import { createSqlStorage } from './durable-objects/sql-storage-test-utils';

const app = new Hono<{ Bindings: Env }>().route('/api/usage', usageRoutes);
const provider = {
  providerId: 'workers-ai',
  providerName: 'Cloudflare Workers AI',
  dialect: 'openai',
};
const model = PLATFORM_AI_MODELS.find(
  (m) => m.provider === 'workers-ai' && m.costPer1kInputTokens > 0
)!;
let db: Database.Database;
let counter: AiTokenBudgetCounter;
let env: Env;

beforeEach(() => {
  db = new Database(':memory:');
  counter = new AiTokenBudgetCounter(
    {
      storage: {
        sql: createSqlStorage(db),
        transactionSync: <T>(fn: () => T) => db.transaction(fn)(),
      },
      blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    } as never,
    {} as never
  );
  const rows = new Map<string, string>();
  env = {
    AI_GATEWAY_ID: 'gateway',
    CF_ACCOUNT_ID: 'account',
    KV: {
      get: async (key: string, type?: string) => {
        const value = rows.get(key);
        return value === undefined ? null : type === 'json' ? JSON.parse(value) : value;
      },
      put: async (key: string, value: string) => void rows.set(key, value),
    },
    AI_TOKEN_BUDGET_COUNTER: { idFromName: (name: string) => name, get: () => counter },
  } as unknown as Env;
  gateway.logs = [
    {
      id: 'sam-request',
      model: model.id,
      provider: 'workers-ai',
      tokens_in: 100,
      tokens_out: 50,
      cost: 0.01,
      success: true,
      cached: false,
      created_at: new Date().toISOString(),
      metadata: { userId: 'user' },
    },
  ];
});
afterEach(() => db.close());

async function usage() {
  const response = await app.request('/api/usage/ai?period=7d', {}, env);
  expect(response.status).toBe(200);
  return response.json();
}

for (const storage of ['SQLite', 'KV fallback']) {
  describe(`gateway provenance (${storage})`, () => {
    beforeEach(() => {
      if (storage === 'KV fallback') env.AI_TOKEN_BUDGET_COUNTER = undefined;
    });

    it('counts one Gateway log plus its local-meter mirror once in every total and breakdown', async () => {
      // A nonzero mirror price proves cost dedup too, independently of SAM currently recording $0.
      await incrementProviderUsage(
        env.KV,
        'user',
        { ...provider, gatewayRouted: true },
        100,
        50,
        env,
        0.01,
        model.id
      );
      const data = await usage();
      expect(data).toMatchObject({
        totalRequests: 1,
        totalInputTokens: 100,
        totalOutputTokens: 50,
        totalCostUsd: 0.01,
      });
      for (const rows of [data.byModel, data.byProvider, data.byDay]) {
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          requests: 1,
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0.01,
        });
      }
      // Reading the display must not mutate accounting counters.
      const entries = await getProviderUsage(env.KV, 'user', new Date(0), env);
      expect(entries[0]).toMatchObject({
        requests: 1,
        estimatedCostUsd: 0.01,
        gatewayUsage: { requests: 1 },
      });
    });

    it('keeps a direct call to the identical provider alongside a Gateway call', async () => {
      await incrementProviderUsage(
        env.KV,
        'user',
        { ...provider, gatewayRouted: true },
        100,
        50,
        env,
        0.01
      );
      await incrementProviderUsage(env.KV, 'user', provider, 200, 80, env, 0.02, model.id);
      const data = await usage();
      expect(data).toMatchObject({
        totalRequests: 2,
        totalInputTokens: 300,
        totalOutputTokens: 130,
      });
      expect(data.totalCostUsd).toBeCloseTo(0.03);
      if (storage === 'SQLite') {
        expect(data.byModel[0]).toMatchObject({ requests: 2, inputTokens: 300, outputTokens: 130 });
        expect(data.byDay[0].requests).toBe(2);
      }
    });

    it('counts direct passthrough with no Gateway log', async () => {
      gateway.logs = [];
      await incrementProviderUsage(env.KV, 'user', provider, 200, 80, env, 0.02, model.id);
      expect(await usage()).toMatchObject({
        totalRequests: 1,
        totalInputTokens: 200,
        totalOutputTokens: 80,
        totalCostUsd: 0.02,
      });
    });

    it('shows all local counters when no Gateway is configured', async () => {
      env.AI_GATEWAY_ID = '';
      await incrementProviderUsage(env.KV, 'user', provider, 200, 80, env, 0.02, model.id);
      expect(await usage()).toMatchObject({
        totalRequests: 1,
        totalInputTokens: 200,
        totalOutputTokens: 80,
        totalCostUsd: 0.02,
      });
    });
  });
}

it('the real SAM step writer retains daily budgets and the cost-cap estimate while display counts once', async () => {
  await recordOperatorStepUsage(env, 'user', { model: model.id } as never, model, {
    usage: { inputTokens: 100, outputTokens: 50 },
    request: {},
    text: '',
    reasoningText: undefined,
    toolCalls: [],
  });
  expect(await usage()).toMatchObject({
    totalRequests: 1,
    totalInputTokens: 100,
    totalOutputTokens: 50,
  });
  const date = new Date().toISOString().slice(0, 10);
  expect(await counter.get(date)).toEqual({ inputTokens: 100, outputTokens: 50 });
  const admission = await counter.getGatewayAdmissionSnapshot(date, date.slice(0, 7), null);
  expect(admission.estimateMonthUsd).toBeGreaterThan(0);
  expect((await counter.getProviderUsage(date))[0]).toMatchObject({
    requests: 1,
    gatewayUsage: { requests: 1 },
  });
});

it('upgrades a pre-provenance table additively and preserves its unclassified totals', async () => {
  await incrementProviderUsage(env.KV, 'user', provider, 200, 80, env, 0.02);
  const legacy = new Database(':memory:');
  legacy.exec(`CREATE TABLE ai_provider_usage (
    budget_date TEXT NOT NULL, provider_id TEXT NOT NULL, provider_name TEXT NOT NULL,
    provider_dialect TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd REAL NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
    PRIMARY KEY (budget_date, provider_id, provider_dialect))`);
  legacy
    .prepare('INSERT INTO ai_provider_usage VALUES (?, ?, ?, ?, 1, 200, 80, 0.02, 0)')
    .run(
      new Date().toISOString().slice(0, 10),
      provider.providerId,
      provider.providerName,
      provider.dialect
    );
  const state = {
    storage: {
      sql: createSqlStorage(legacy),
      transactionSync: <T>(fn: () => T) => legacy.transaction(fn)(),
    },
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
  };
  try {
    const upgraded = new AiTokenBudgetCounter(state as never, {} as never);
    // Constructor is repeatable and never rewrites/drops old aggregate records.
    new AiTokenBudgetCounter(state as never, {} as never);
    await upgraded.incrementProviderUsage(
      new Date().toISOString().slice(0, 10),
      { ...provider, gatewayRouted: true },
      100,
      50,
      0.01
    );
    expect((await upgraded.getProviderUsage('1970-01-01'))[0]).toMatchObject({
      requests: 2,
      inputTokens: 300,
      estimatedCostUsd: 0.03,
      gatewayUsage: { requests: 1, inputTokens: 100, estimatedCostUsd: 0.01 },
    });
  } finally {
    legacy.close();
  }
});

it('the real proxy writer excludes Gateway mirrors but retains same-provider direct passthrough', async () => {
  const options = {
    env,
    userId: 'user',
    format: 'openai' as const,
    provider,
    costModelId: model.id,
  };
  await attachTokenUsageAccounting(
    new Response(JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 50 } }), {
      headers: { 'content-type': 'application/json' },
    }),
    options
  );
  expect(await usage()).toMatchObject({
    totalRequests: 1,
    totalInputTokens: 100,
    totalOutputTokens: 50,
  });
  await attachTokenUsageAccounting(
    new Response(JSON.stringify({ usage: { prompt_tokens: 200, completion_tokens: 80 } }), {
      headers: { 'content-type': 'application/json' },
    }),
    { ...options, directUpstream: true }
  );
  expect(await usage()).toMatchObject({
    totalRequests: 2,
    totalInputTokens: 300,
    totalOutputTokens: 130,
  });
  const date = new Date().toISOString().slice(0, 10);
  expect(await counter.get(date)).toEqual({ inputTokens: 300, outputTokens: 130 });
});
