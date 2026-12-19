/**
 * A trace must be attributed to the model the request was actually sent to. An admin
 * OpenAI-compatible endpoint can route diagnosis to a model other than `DEBUG_AGENT_MODEL`; the
 * real resolver is wrapped here and only its routed model name is replaced, so everything from
 * `complete()` to the stored document and index row runs as in production.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ROUTED_MODEL = 'routed/provider-model-7b';

vi.mock('../../../src/services/llm-chat-target', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/services/llm-chat-target')>();
  return {
    ...actual,
    resolveWorkersAiChatTargetWithin: async (
      ...args: Parameters<typeof actual.resolveWorkersAiChatTargetWithin>
    ) => {
      const target = await actual.resolveWorkersAiChatTargetWithin(...args);
      return target ? { ...target, model: ROUTED_MODEL } : target;
    },
  };
});

const { platformSettings } = await import('../../../src/db/schema');
const { runDebugDiagnosis } = await import('../../../src/services/debug-agent');
const { createSchemaTables, createSqliteD1 } = await import('../../helpers/sqlite-d1');

describe('debugging-agent trace model attribution', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('records the routed model per turn, on the document and in the index', async () => {
    const main = new Database(':memory:');
    createSchemaTables(main, [platformSettings]);
    main.exec(`
      CREATE TABLE debug_diagnoses (
        id TEXT PRIMARY KEY, error_id TEXT, start_time TEXT NOT NULL, end_time TEXT NOT NULL,
        diagnosis TEXT NOT NULL, model TEXT NOT NULL, turns INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
        daily_tokens_used INTEGER NOT NULL, daily_token_limit INTEGER NOT NULL,
        idea_id TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    main.exec(
      readFileSync(
        fileURLToPath(
          new URL('../../../src/db/migrations/0272_debug_agent_traces.sql', import.meta.url)
        ),
        'utf8'
      )
    );
    const objects = new Map<string, string>();
    const kv = new Map<string, string>();
    const sentModels: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        sentModels.push((JSON.parse(String(init?.body)) as { model: string }).model);
        return Response.json({
          choices: [{ message: { content: '## Summary\nRouted.', tool_calls: [] } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      })
    );
    const env = {
      DATABASE: createSqliteD1(main),
      KV: {
        get: async (key: string) => kv.get(key) ?? null,
        put: async (key: string, value: string) => void kv.set(key, value),
      },
      R2: { put: async (key: string, value: string) => void objects.set(key, value) },
      CF_API_TOKEN: 'server-only-cloudflare-token',
      CF_ACCOUNT_ID: 'account-1',
      AI_GATEWAY_ID: 'sam',
    } as never;

    await runDebugDiagnosis(env, 'admin-1', {
      startTime: '2026-12-09T10:00:00.000Z',
      endTime: '2026-12-09T11:00:00.000Z',
    });

    expect(sentModels).toEqual([ROUTED_MODEL]);
    const document = JSON.parse([...objects.values()][0]!) as {
      model: string;
      config: { model: string };
      turns: Array<{ model: string }>;
    };
    expect(document.model).toBe(ROUTED_MODEL);
    expect(document.turns.map((turn) => turn.model)).toEqual([ROUTED_MODEL]);
    // The configured model stays visible as configuration, distinct from what was called.
    expect(document.config.model).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1017');
    expect(main.prepare('SELECT model FROM debug_agent_traces').get()).toEqual({
      model: ROUTED_MODEL,
    });
  });
});
