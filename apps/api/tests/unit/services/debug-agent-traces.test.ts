/**
 * Full debugging-agent run traces through the real inline driver (`runDebugDiagnosis`), the real
 * D1 migration SQL on SQLite, and an in-memory R2 bucket. The model endpoint is the only fake.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { platformSettings } from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { runOperationsTelemetryRetention } from '../../../src/scheduled/operations-telemetry-retention';
import { runDebugDiagnosis } from '../../../src/services/debug-agent';
import {
  DEBUG_AGENT_TRACE_PREFIX,
  type DebugAgentTraceDocument,
  getDebugAgentTrace,
  listDebugAgentTraces,
} from '../../../src/services/debug-agent-traces';
import { createSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const TRACE_MIGRATION = readFileSync(
  fileURLToPath(new URL('../../../src/db/migrations/0272_debug_agent_traces.sql', import.meta.url)),
  'utf8'
);
const SECRET = 'sk-ant-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

interface FakeR2 {
  bucket: R2Bucket;
  objects: Map<string, string>;
}

function createR2(
  overrides: Partial<Record<'put' | 'delete', (...args: unknown[]) => unknown>> = {}
): FakeR2 {
  const objects = new Map<string, string>();
  const bucket = {
    put: vi.fn(
      overrides.put ??
        (async (key: string, value: string) => {
          objects.set(key, value);
          return {};
        })
    ),
    get: vi.fn(async (key: string) => {
      const value = objects.get(key);
      return value === undefined ? null : { text: async () => value };
    }),
    delete: vi.fn(
      overrides.delete ??
        (async (keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
        })
    ),
  } as unknown as R2Bucket;
  return { bucket, objects };
}

function createKv(): KVNamespace {
  const values = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
  } as unknown as KVNamespace;
}

function setup(options: { r2?: FakeR2; env?: Partial<Env> } = {}) {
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
  main.exec(TRACE_MIGRATION);
  const observability = new Database(':memory:');
  observability.exec(`
    CREATE TABLE platform_errors (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL,
      stack TEXT, context TEXT, user_id TEXT, node_id TEXT, workspace_id TEXT,
      task_id TEXT, session_id TEXT,
      ip_address TEXT, user_agent TEXT, timestamp INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
  `);
  const timestamp = Date.parse('2026-12-01T10:00:00.000Z');
  observability
    .prepare(
      `INSERT INTO platform_errors
        (id, source, level, message, stack, context, user_id, node_id, workspace_id,
         ip_address, user_agent, timestamp, created_at)
       VALUES ('err-1', 'api', 'error', ?, NULL, ?, 'user-private', NULL, NULL,
               '192.0.2.1', 'private-agent', ?, ?)`
    )
    .run(
      `provider failed with ${SECRET}`,
      JSON.stringify({ authorization: 'Bearer abcdefghijklmnopqrstuvwxyz' }),
      timestamp,
      timestamp
    );
  const r2 = options.r2 ?? createR2();
  const env = {
    DATABASE: createSqliteD1(main),
    OBSERVABILITY_DATABASE: createSqliteD1(observability),
    KV: createKv(),
    R2: r2.bucket,
    CF_API_TOKEN: 'server-only-cloudflare-token',
    CF_ACCOUNT_ID: 'account-1',
    AI_GATEWAY_ID: 'sam',
    ...options.env,
  } as Env;
  return { main, env, r2 };
}

function toolTurn(id: string, args = '{}') {
  return {
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            { id, type: 'function', function: { name: 'get_recent_errors', arguments: args } },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  };
}

function finalTurn(content: string) {
  return {
    choices: [{ message: { content, tool_calls: [] } }],
    usage: { prompt_tokens: 180, completion_tokens: 30, total_tokens: 210 },
  };
}

/** Model endpoint fake. Records the exact messages array the model received on each call. */
function stubModel(responses: unknown[], repeatLast = false) {
  const seen: Array<Array<{ role: string; content: string | null }>> = [];
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: string | null }>;
    };
    seen.push(body.messages);
    const response = repeatLast && responses.length === 1 ? responses[0] : responses.shift();
    if (!response) throw new Error('unexpected model call');
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, seen };
}

function storedDocument(r2: FakeR2): {
  key: string;
  raw: string;
  document: DebugAgentTraceDocument;
} {
  expect(r2.objects.size).toBe(1);
  const [key, raw] = [...r2.objects.entries()][0]!;
  return { key, raw, document: JSON.parse(raw) as DebugAgentTraceDocument };
}

describe('debugging-agent run traces (inline driver)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stores a complete, redacted trace for a successful run and indexes it', async () => {
    const { main, env, r2 } = setup();
    const { seen } = stubModel([
      toolTurn('call-1', JSON.stringify({ note: `look for ${SECRET}` })),
      finalTurn(
        `## Summary\nThe provider call failed (key ${SECRET}); ops@example.com saw it from 203.0.113.7.`
      ),
    ]);

    const diagnosis = await runDebugDiagnosis(env, 'admin-1', { errorId: 'err-1' });

    const { key, raw, document } = storedDocument(r2);
    expect(key.startsWith(DEBUG_AGENT_TRACE_PREFIX)).toBe(true);
    expect(key).toMatch(/^debug-agent-traces\/\d{4}\/\d{2}\/[0-9A-Z]+\.json$/);
    expect(document).toMatchObject({
      schemaVersion: 1,
      driver: 'inline',
      featureKey: 'deployment-debug-agent',
      model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
      config: { maxTurns: 6, model: '@cf/deepseek-ai/deepseek-v4.1-flash-1017' },
      input: { errorId: 'err-1' },
      runId: null,
      diagnosisId: diagnosis.id,
      outcome: 'succeeded',
      failure: null,
      usage: { turns: 2, inputTokens: 280, outputTokens: 50 },
    });
    expect(document.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'assistant',
    ]);
    // The tool result is stored exactly as the model saw it on the next turn.
    expect(document.messages[3]!.content).toBe(seen[1]![3]!.content);
    expect(document.messages[3]!.tool_call_id).toBe('call-1');
    expect(document.messages[2]!.tool_calls?.[0]?.function.name).toBe('get_recent_errors');
    expect(document.turns).toHaveLength(2);
    expect(document.turns[0]).toMatchObject({ turn: 1, promptTokens: 100, completionTokens: 20 });
    expect(document.turns[1]).toMatchObject({ turn: 2, promptTokens: 180, completionTokens: 30 });
    expect(document.turns[0]!.maxTokens).toBeGreaterThan(0);
    expect(document.toolCalls).toEqual([
      expect.objectContaining({
        turn: 1,
        toolCallId: 'call-1',
        name: 'get_recent_errors',
        resultMessageIndex: 3,
      }),
    ]);
    // The trace keeps the saved diagnosis, with personal data additionally scrubbed.
    expect(document.diagnosis).toBe(
      diagnosis.diagnosis
        .replace('ops@example.com', '[REDACTED]')
        .replace('203.0.113.7', '[REDACTED]')
    );

    // Redaction: the secret appears in a tool result, a tool-call argument and the final text.
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain('user-private');
    expect(raw).not.toContain('192.0.2.1');
    expect(raw).not.toContain('ops@example.com');
    expect(raw).not.toContain('203.0.113.7');
    expect(raw).toContain('[REDACTED]');
    expect(document.toolCalls[0]!.arguments).toContain('[REDACTED]');

    const row = main.prepare('SELECT * FROM debug_agent_traces').get() as Record<string, unknown>;
    expect(row).toMatchObject({
      id: document.traceId,
      r2_key: key,
      driver: 'inline',
      outcome: 'succeeded',
      failure_code: null,
      diagnosis_id: diagnosis.id,
      error_id: 'err-1',
      turns: 2,
      size_bytes: new TextEncoder().encode(raw).byteLength,
    });
    const fetched = await getDebugAgentTrace(env, document.traceId);
    expect(fetched?.document).toEqual(document);
  });

  it('stores a failed trace when the run hits its turn limit, with no diagnosis row', async () => {
    const { main, env, r2 } = setup({ env: { DEBUG_AGENT_MAX_TURNS: '2' } as Partial<Env> });
    stubModel([toolTurn('call-1')], true);

    await expect(runDebugDiagnosis(env, 'admin-1', { errorId: 'err-1' })).rejects.toThrow(
      'turn limit'
    );

    const { document } = storedDocument(r2);
    expect(document).toMatchObject({
      outcome: 'failed',
      diagnosisId: null,
      diagnosis: null,
      failure: { code: 'TURN_LIMIT' },
      usage: { turns: 2 },
    });
    expect(document.failure?.message).toContain('turn limit');
    expect(document.messages.filter((message) => message.role === 'tool')).toHaveLength(2);
    expect(document.toolCalls.map((call) => call.turn)).toEqual([1, 2]);
    expect(main.prepare('SELECT COUNT(*) AS count FROM debug_diagnoses').get()).toEqual({
      count: 0,
    });
    expect(main.prepare('SELECT outcome, failure_code FROM debug_agent_traces').get()).toEqual({
      outcome: 'failed',
      failure_code: 'TURN_LIMIT',
    });
  });

  it('stores a failed trace when the model call itself errors', async () => {
    const { env, r2 } = setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('bad', { status: 400 }))
    );

    await expect(runDebugDiagnosis(env, 'admin-1', { errorId: 'err-1' })).rejects.toThrow(
      'HTTP 400'
    );

    const { document } = storedDocument(r2);
    expect(document).toMatchObject({
      outcome: 'failed',
      failure: { code: 'PERMANENT_EXECUTION' },
      usage: { turns: 0 },
    });
    expect(document.messages.map((message) => message.role)).toEqual(['system', 'user']);
  });

  it('lists successful and failed runs from the index, newest first', async () => {
    const { env } = setup({ env: { DEBUG_AGENT_MAX_TURNS: '1' } as Partial<Env> });
    stubModel([finalTurn('## Summary\nfine')]);
    await runDebugDiagnosis(env, 'admin-1', { errorId: 'err-1' });
    stubModel([toolTurn('call-1')], true);
    await expect(runDebugDiagnosis(env, 'admin-1', { errorId: 'err-1' })).rejects.toThrow();

    const all = await listDebugAgentTraces(env, {});
    expect(all.truncated).toBe(false);
    expect(all.traces.map((trace) => trace.outcome).sort()).toEqual(['failed', 'succeeded']);
    const failed = await listDebugAgentTraces(env, { outcome: 'failed' });
    expect(failed.traces).toHaveLength(1);
    expect(failed.traces[0]).toMatchObject({ failureCode: 'TURN_LIMIT', diagnosisId: null });
    const limited = await listDebugAgentTraces(env, { limit: 1 });
    expect(limited).toMatchObject({ truncated: true });
    expect(limited.traces).toHaveLength(1);
    const succeeded = all.traces.find((trace) => trace.outcome === 'succeeded');
    const byDiagnosis = await listDebugAgentTraces(env, {
      diagnosisId: succeeded?.diagnosisId ?? '',
    });
    expect(byDiagnosis.traces.map((trace) => trace.id)).toEqual([succeeded?.id]);
    const future = await listDebugAgentTraces(env, { since: '2999-01-01T00:00:00.000Z' });
    expect(future.traces).toHaveLength(0);
  });

  it('a failed R2 write does not break the diagnosis and logs a structured warning', async () => {
    const r2 = createR2({
      put: async () => {
        throw new Error('R2 unavailable');
      },
    });
    const { main, env } = setup({ r2 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubModel([toolTurn('call-1'), finalTurn('## Summary\nStill diagnosed.')]);

    const diagnosis = await runDebugDiagnosis(env, 'admin-1', { errorId: 'err-1' });

    expect(diagnosis.diagnosis).toContain('Still diagnosed');
    expect(main.prepare('SELECT COUNT(*) AS count FROM debug_diagnoses').get()).toEqual({
      count: 1,
    });
    expect(main.prepare('SELECT COUNT(*) AS count FROM debug_agent_traces').get()).toEqual({
      count: 0,
    });
    const logged = warn.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(logged).toContain('debug_agent_trace.write_failed');
    expect(logged).toContain('R2 unavailable');
  });

  it('a failed trace write leaves the original failure intact', async () => {
    const r2 = createR2({
      put: async () => {
        throw new Error('R2 unavailable');
      },
    });
    const { env } = setup({ r2, env: { DEBUG_AGENT_MAX_TURNS: '1' } as Partial<Env> });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubModel([toolTurn('call-1')], true);

    await expect(runDebugDiagnosis(env, 'admin-1', { errorId: 'err-1' })).rejects.toThrow(
      'turn limit'
    );
  });

  it('a hung R2 write is abandoned after the configured timeout', async () => {
    const r2 = createR2({ put: () => new Promise(() => undefined) });
    const { main, env } = setup({ r2 });
    main
      .prepare(
        "INSERT INTO platform_settings (key, value, updated_at) VALUES ('operations.debugAgentTraceWriteTimeoutMs', '500', '2026-12-01T00:00:00.000Z')"
      )
      .run();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubModel([finalTurn('## Summary\nQuick.')]);

    const started = Date.now();
    const diagnosis = await runDebugDiagnosis(env, 'admin-1', { errorId: 'err-1' });

    expect(diagnosis.diagnosis).toContain('Quick');
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('writes no object when the index row cannot be written, so nothing is left unswept', async () => {
    const { main, env, r2 } = setup();
    main.exec('DROP TABLE debug_agent_traces');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubModel([finalTurn('## Summary\nfine')]);

    const diagnosis = await runDebugDiagnosis(env, 'admin-1', { errorId: 'err-1' });

    expect(diagnosis.diagnosis).toContain('fine');
    expect(r2.bucket.put).not.toHaveBeenCalled();
    expect(r2.objects.size).toBe(0);
  });

  it('removes the index row when the object write fails', async () => {
    const r2 = createR2({
      put: async () => {
        throw new Error('R2 unavailable');
      },
    });
    const { main, env } = setup({ r2 });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubModel([finalTurn('## Summary\nfine')]);

    await runDebugDiagnosis(env, 'admin-1', { errorId: 'err-1' });

    expect(r2.bucket.put).toHaveBeenCalledTimes(1);
    expect(main.prepare('SELECT COUNT(*) AS count FROM debug_agent_traces').get()).toEqual({
      count: 0,
    });
  });

  it('withholds a document whose key is outside the trace prefix or is not JSON', async () => {
    const { main, env, r2 } = setup();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const insert = main.prepare(
      `INSERT INTO debug_agent_traces (id, r2_key, schema_version, driver, feature_key, model, outcome, created_at)
       VALUES (?, ?, 1, 'inline', 'f', 'm', 'succeeded', '2026-12-09T00:00:00.000Z')`
    );
    r2.objects.set('node-log-captures/x.json.gz', '{"private":true}');
    insert.run('foreign', 'node-log-captures/x.json.gz');
    r2.objects.set(`${DEBUG_AGENT_TRACE_PREFIX}2026/12/corrupt.json`, '{not json');
    insert.run('corrupt', `${DEBUG_AGENT_TRACE_PREFIX}2026/12/corrupt.json`);
    r2.objects.set(`${DEBUG_AGENT_TRACE_PREFIX}2026/12/good.json`, '{"traceId":"good"}');
    insert.run('good', `${DEBUG_AGENT_TRACE_PREFIX}2026/12/good.json`);

    expect((await getDebugAgentTrace(env, 'foreign'))?.document).toBeNull();
    expect(r2.bucket.get).not.toHaveBeenCalledWith('node-log-captures/x.json.gz');
    expect((await getDebugAgentTrace(env, 'corrupt'))?.document).toBeNull();
    expect((await getDebugAgentTrace(env, 'good'))?.document).toEqual({ traceId: 'good' });
  });
});

describe('debugging-agent trace retention sweep', () => {
  it('deletes only traces older than the configured retention, objects and rows together', async () => {
    const { main, env, r2 } = setup();
    main
      .prepare(
        "INSERT INTO platform_settings (key, value, updated_at) VALUES ('operations.debugAgentTraceRetentionDays', '30', '2026-12-01T00:00:00.000Z')"
      )
      .run();
    const now = new Date('2026-12-09T03:00:00.000Z');
    const seed = (id: string, createdAt: string) => {
      const key = `${DEBUG_AGENT_TRACE_PREFIX}2026/11/${id}.json`;
      r2.objects.set(key, '{}');
      main
        .prepare(
          `INSERT INTO debug_agent_traces (id, r2_key, schema_version, driver, feature_key, model, outcome, created_at)
           VALUES (?, ?, 1, 'inline', 'platform-feedback-triage', 'm', 'succeeded', ?)`
        )
        .run(id, key, createdAt);
    };
    seed('old-1', '2026-10-01T00:00:00.000Z');
    seed('old-2', '2026-11-09T02:59:59.000Z');
    seed('fresh-1', '2026-11-09T03:00:01.000Z');
    seed('fresh-2', '2026-12-08T00:00:00.000Z');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // Drive the real daily retention entry point. Other telemetry stores have no tables in this
    // fixture; their purges fail in isolation and must not stop this one (rule 53).
    const result = await runOperationsTelemetryRetention(env, '0 3 * * *', now);

    expect(result.debugAgentTracesDeleted).toBe(2);
    expect(
      (
        main.prepare('SELECT id FROM debug_agent_traces ORDER BY id').all() as Array<{ id: string }>
      ).map((row) => row.id)
    ).toEqual(['fresh-1', 'fresh-2']);
    expect([...r2.objects.keys()].sort()).toEqual([
      `${DEBUG_AGENT_TRACE_PREFIX}2026/11/fresh-1.json`,
      `${DEBUG_AGENT_TRACE_PREFIX}2026/11/fresh-2.json`,
    ]);
    vi.restoreAllMocks();
  });
});
