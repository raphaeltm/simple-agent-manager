import { readdirSync, readFileSync } from 'node:fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../../src/db/schema';
import type { Env } from '../../../src/env';
import { log } from '../../../src/lib/logger';
import { ENVIRONMENT_REPORT_ID_PREFIX } from '../../../src/services/environment-report-identity';
import { redactEnvironmentReportData } from '../../../src/services/environment-report-redaction';
import { purgeExpiredErrors, queryErrors } from '../../../src/services/observability';
import { runPlatformFeedbackTriage } from '../../../src/services/platform-feedback-triage';
import {
  callMcpTool,
  createJsonKv,
  createMcpApp,
  seedActiveMcpWorkspace,
  storeMcpToken,
  toolResult,
} from '../../helpers/mcp-route';
import { createAllSchemaTables, createSqliteD1 } from '../../helpers/sqlite-d1';

const databases: Database.Database[] = [];
afterEach(() => {
  databases.splice(0).forEach((database) => database.close());
  vi.restoreAllMocks();
});

const owner = {
  workspaceId: 'report-workspace',
  projectId: 'report-project',
  taskId: 'report-task',
  userId: 'report-user',
  chatSessionId: 'report-chat',
  agentSessionId: 'report-agent',
};
const report = {
  category: 'network',
  severity: 'high',
  description: 'Package mirror is unreachable',
};

interface StoredReport {
  id: string;
  source: string;
  level: string;
  message: string;
  context: string;
  workspace_id: string;
  task_id: string | null;
  session_id: string | null;
  user_id: string;
}

describe('environment reports through the real MCP route and shipped observability SQL', () => {
  let main: Database.Database;
  let observability: Database.Database;
  let env: Env;
  let app: Awaited<ReturnType<typeof createMcpApp>>;
  const rows = () =>
    observability
      .prepare('SELECT * FROM platform_errors ORDER BY timestamp, id')
      .all() as StoredReport[];
  const send = async (args: Record<string, unknown> = report) =>
    callMcpTool(app, env, 'report-token', 'report_environment_issue', args);

  beforeEach(async () => {
    main = new Database(':memory:');
    observability = new Database(':memory:');
    databases.push(main, observability);
    createAllSchemaTables(main, schema);
    const migrations = new URL('../../../src/db/migrations/observability/', import.meta.url);
    for (const file of readdirSync(migrations)
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      observability.exec(readFileSync(new URL(file, migrations), 'utf8'));
    }
    seedActiveMcpWorkspace(main, owner);
    env = {
      DATABASE: createSqliteD1(main),
      OBSERVABILITY_DATABASE: createSqliteD1(observability),
      KV: createJsonKv(),
      REQUIRE_APPROVAL: 'false',
    } as Env;
    await storeMcpToken(env.KV, 'report-token', owner);
    app = await createMcpApp();
  });

  it('preserves the full category independently of the rendered message limit', async () => {
    env.OBSERVABILITY_ERROR_MESSAGE_MAX_LENGTH = '8';
    const category = 'network-connectivity';
    expect(toolResult(await send({ ...report, category }))).toMatchObject({ status: 'reported' });
    expect(JSON.parse(rows()[0]!.context)).toMatchObject({ category, severity: report.severity });
  });

  it('does not log storage exceptions that may echo secret bind values', async () => {
    const secret = 'private-opaque-storage-value';
    const warning = vi.spyOn(log, 'warn').mockImplementation(() => {});
    observability.exec(`CREATE TRIGGER refuse_report BEFORE INSERT ON platform_errors
      BEGIN SELECT RAISE(ABORT, '${secret}'); END`);
    expect(toolResult(await send())).toMatchObject({ status: 'report_failed' });
    expect(warning).toHaveBeenCalled();
    expect(JSON.stringify(warning.mock.calls)).not.toContain(secret);
  });

  it('does not claim a report was lost when readback fails after the insert commits', async () => {
    const prepare = env.OBSERVABILITY_DATABASE.prepare.bind(env.OBSERVABILITY_DATABASE);
    vi.spyOn(env.OBSERVABILITY_DATABASE, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!sql.includes('SELECT source, level, message')) return statement;
      return {
        ...statement,
        bind: (...values: unknown[]) => ({
          ...statement.bind(...values),
          first: async () => {
            throw new Error('Readback unavailable');
          },
        }),
      } as D1PreparedStatement;
    });
    expect(toolResult(await send())).toEqual({
      status: 'report_failed',
      note: 'Issue storage could not be confirmed. Retry later.',
    });
    expect(rows()).toHaveLength(1);
  });

  it.each([
    ['low', 'info'],
    ['medium', 'warn'],
    ['high', 'error'],
    ['critical', 'error'],
  ])(
    'stores %s with the right level, source, context and verified attribution',
    async (severity, level) => {
      const response = await send({
        ...report,
        severity,
        ...{
          workspaceId: 'forged-workspace',
          projectId: 'forged-project',
          taskId: 'forged-task',
          sessionId: 'forged-chat',
          userId: 'forged-user',
        },
      });
      expect(response.error).toBeUndefined();
      expect(rows()).toHaveLength(1);
      const row = rows()[0]!;
      expect(row).toMatchObject({
        source: 'api',
        level,
        workspace_id: owner.workspaceId,
        task_id: owner.taskId,
        session_id: owner.chatSessionId,
        user_id: owner.userId,
      });
      expect(row.id.startsWith(ENVIRONMENT_REPORT_ID_PREFIX)).toBe(true);
      expect(JSON.parse(row.context)).toMatchObject({
        severity,
        category: 'network',
        projectId: owner.projectId,
        agentSessionId: owner.agentSessionId,
      });
      expect(row.message).toContain(`[Environment report: ${severity}]`);
      expect(toolResult(response)).toMatchObject({ status: 'reported' });
      // The existing admin reader must display these same rows and correlation fields.
      const admin = await queryErrors(env.OBSERVABILITY_DATABASE, {
        workspaceId: owner.workspaceId,
      });
      expect(admin.errors).toHaveLength(1);
      expect(admin.errors[0]).toMatchObject({ level, context: { severity, category: 'network' } });
    }
  );

  it('does not acknowledge absent storage', async () => {
    env.OBSERVABILITY_DATABASE = undefined as unknown as D1Database;
    expect(toolResult(await send())).toEqual({
      status: 'report_failed',
      note: 'Issue storage could not be confirmed. Retry later.',
    });
    expect(rows()).toHaveLength(0);
  });

  it.each(['ABORT', 'IGNORE'])('does not acknowledge a %s refused insert', async (refusal) => {
    const action = refusal === 'ABORT' ? "RAISE(ABORT, 'storage refuses report')" : 'RAISE(IGNORE)';
    observability.exec(
      `CREATE TRIGGER refuse_report BEFORE INSERT ON platform_errors BEGIN SELECT ${action}; END`
    );
    expect(toolResult(await send())).toEqual({
      status: 'report_failed',
      note: 'Issue storage could not be confirmed. Retry later.',
    });
    expect(rows()).toHaveLength(0);
  });

  it.each([
    [{ ...report, category: ' ' }, 'category is required'],
    [{ ...report, severity: 'fatal' }, 'severity must be one of: low, medium, high, critical'],
    [{ ...report, description: '' }, 'description is required'],
  ])('keeps current parameter errors', async (args, message) => {
    expect((await send(args)).error).toEqual({ code: -32602, message });
    expect(rows()).toHaveLength(0);
  });

  it('stores oversized diagnostics bounded without discarding report metadata', async () => {
    env.WORKSPACE_TOOL_DIAGNOSTIC_MAX_BYTES = '256';
    expect(
      toolResult(await send({ ...report, diagnosticData: { text: '界'.repeat(20_000) } }))
    ).toMatchObject({ status: 'reported' });
    const context = JSON.parse(rows()[0]!.context);
    expect(
      new TextEncoder().encode(JSON.stringify(context.diagnosticData)).byteLength
    ).toBeLessThanOrEqual(256);
    expect(context.diagnosticData.contextTruncated).toBe(true);
    expect(context).toMatchObject({
      category: 'network',
      severity: 'high',
      projectId: owner.projectId,
    });
  });

  it('redacts free text, sensitive nested keys and token shapes before storage or previews', async () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const password = 'example-private-value';
    await send({
      ...report,
      category: `network ${token}`,
      description: `password=${password} ${token}`,
      diagnosticData: { OPENAI_API_KEY: password, nested: { password, text: token } },
    });
    const stored = JSON.stringify(rows());
    expect(stored).not.toContain(token);
    expect(stored).not.toContain(password);
    expect(stored).toContain('[REDACTED]');
    observability.exec('DELETE FROM platform_errors');
    await send({
      ...report,
      diagnosticData: { padding: ' '.repeat(470), text: `${token} ${'filler '.repeat(4000)}` },
    });
    expect(JSON.stringify(rows())).not.toContain(token);
    expect(JSON.stringify(rows())).not.toContain('ghp_');
  });

  it('fails truthfully if configured context cannot preserve required metadata', async () => {
    env.OBSERVABILITY_ERROR_CONTEXT_MAX_LENGTH = '8';
    expect(toolResult(await send())).toMatchObject({ status: 'report_failed' });
    expect(rows()).toHaveLength(0);
  });

  it('keeps useful description and ordinary diagnostic values', async () => {
    expect(
      toolResult(await send({ ...report, diagnosticData: { step: 'fetch', status: 503 } }))
    ).toMatchObject({ status: 'reported' });
    expect(rows()[0]!.message).toContain(report.description);
    expect(JSON.parse(rows()[0]!.context).diagnosticData).toEqual({
      data: { step: 'fetch', status: 503 },
    });
  });

  it.each([
    [
      'camelCase token keys',
      {
        diagnosticData: {
          accessToken: 'opaque-provider-value',
          refreshToken: 'opaque-provider-value',
        },
      },
    ],
    ['environment assignments', { description: 'OPENAI_API_KEY=opaque-provider-value' }],
    ['serialized JSON text', { diagnosticData: { text: '{"password":"opaque-provider-value"}' } }],
  ])('redacts %s containing opaque credentials', async (_label, fields) => {
    expect(toolResult(await send({ ...report, ...fields }))).toMatchObject({ status: 'reported' });
    expect(JSON.stringify(rows())).not.toContain('opaque-provider-value');
  });

  it('fails truthfully when the diagnostic budget cannot hold its truncation marker', async () => {
    env.WORKSPACE_TOOL_DIAGNOSTIC_MAX_BYTES = '1';
    expect(toolResult(await send({ ...report, diagnosticData: { step: 'fetch' } }))).toMatchObject({
      status: 'report_failed',
    });
    expect(rows()).toHaveLength(0);
  });

  it('redacts camelCase client secrets and access keys consistently with text assignments', async () => {
    await send({
      ...report,
      diagnosticData: { clientSecret: 'opaque-client-secret', accessKey: 'opaque-access-key' },
    });
    expect(JSON.stringify(rows())).not.toContain('opaque-client-secret');
    expect(JSON.stringify(rows())).not.toContain('opaque-access-key');
  });

  it('redacts complete escaped quoted credentials, including suffixes after escaped quotes', async () => {
    const embedded = JSON.stringify({ password: 'prefix"opaque-suffix-value' });
    await send({ ...report, description: embedded, diagnosticData: { text: embedded } });
    expect(JSON.stringify(rows())).not.toContain('opaque-suffix-value');
    expect(JSON.stringify(rows())).not.toContain('prefix');
  });

  it.each([1, 2, 3])(
    'redacts complete credentials inside %s layers of JSON-escaped log text',
    async (depth) => {
      let embedded = JSON.stringify({
        password: 'opaque multi word secret with "quoted" suffix',
        step: 'fetch',
      });
      for (let layer = 0; layer < depth; layer++) embedded = JSON.stringify({ log: embedded });
      expect(
        toolResult(
          await send({ ...report, description: embedded, diagnosticData: { text: embedded } })
        )
      ).toMatchObject({ status: 'reported' });
      const stored = JSON.stringify(rows());
      for (const word of ['opaque', 'multi', 'quoted', 'suffix']) {
        expect(stored).not.toContain(word);
      }
      expect(stored).toContain('[REDACTED]');
      expect(stored).toContain('fetch');
    }
  );

  it.each([1, 2])(
    'redacts before shortening cuts a closing quote at JSON escape depth %s',
    async (depth) => {
      env.OBSERVABILITY_ERROR_MESSAGE_MAX_LENGTH = '180';
      env.WORKSPACE_TOOL_DIAGNOSTIC_MAX_BYTES = '128';
      let embedded = JSON.stringify({
        password: `opaque-prefix-${'private '.repeat(60)}opaque-suffix`,
        step: 'fetch',
      });
      for (let layer = 0; layer < depth; layer++) embedded = JSON.stringify({ log: embedded });
      expect(embedded.indexOf('opaque-suffix')).toBeGreaterThan(180);
      expect(
        toolResult(
          await send({ ...report, description: embedded, diagnosticData: { text: embedded } })
        )
      ).toMatchObject({ status: 'reported' });
      const stored = JSON.stringify(rows());
      expect(stored).not.toContain('opaque-prefix');
      expect(stored).not.toContain('opaque-suffix');
      expect(stored).not.toContain('private');
      expect(rows()[0]!.message).toContain('fetch');
      expect(stored).toContain('[REDACTED]');
    }
  );

  it.each(['ordinary "unmatched quote, fetch failed', 'notes={unmatched brace, fetch failed'])(
    'keeps ordinary diagnostic text after unmatched syntax',
    async (text) => {
      await send({ ...report, description: text, diagnosticData: { text } });
      expect(rows()[0]!.message).toContain(text);
      expect(JSON.parse(rows()[0]!.context).diagnosticData.data.text).toBe(text);
    }
  );

  it('bounds sanitization of a malformed structured credential with a long backslash run', () => {
    const text = `credentials={${'\\'.repeat(60_000)} ordinary text`;
    const started = performance.now();
    expect(redactEnvironmentReportData(text)).toContain('[REDACTED]');
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('bounds sanitization work for long harmless hyphenated input', () => {
    const text = 'alpha-'.repeat(20_000);
    const started = performance.now();
    expect(redactEnvironmentReportData(text)).toBe(text);
    // A generous CPU allowance catches quadratic identifier restarts on 120 KB.
    // This is a local algorithm guard, not a claim about Worker request wall time.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it.each([
    'Authorization: Bearer opaque-provider-value',
    'Proxy-Authorization: Basic opaque-provider-value',
    'Authorization: Bearer abc',
    'accessToken=Bearer abc',
    'Cookie: sid=opaque-provider-value; other=also-private',
    'DATABASE_URL=postgres://operator:opaque-provider-value@localhost/db',
    'DATABASE_URL=redis://:opaque-provider-value@localhost/db',
  ])('redacts complete authentication headers and URI credentials', async (text) => {
    await send({ ...report, description: text, diagnosticData: { text } });
    expect(JSON.stringify(rows())).not.toContain('opaque-provider-value');
    expect(JSON.stringify(rows())).not.toContain('also-private');
    expect(rows()[0]!.message).not.toContain('abc');
  });

  it.each([
    ['payload={"password":"opaque-nested-secret"}', 'payload={"password":"[REDACTED]"}'],
    ['details={"accessToken":"opaque-nested-secret"}', 'details={"accessToken":"[REDACTED]"}'],
    [
      'secret={"value":"opaque-nested-secret", "token":"also-private"} tail',
      'secret=[REDACTED] tail',
    ],
    ['secret=["opaque-nested-secret", {"anything":"also-private"}] tail', 'secret=[REDACTED] tail'],
    ['password="opaque-nested-secret with no closing quote', 'password="[REDACTED]"'],
    ["password='prefix\\'opaque-nested-secret' tail", "password='[REDACTED]' tail"],
  ])(
    'does not let outer assignments or malformed quotes hide credentials',
    async (text, expected) => {
      await send({ ...report, description: text, diagnosticData: { text } });
      expect(JSON.stringify(rows())).not.toContain('opaque-nested-secret');
      expect(JSON.stringify(rows())).not.toContain('also-private');
      expect(rows()[0]!.message).toBe(`[Environment report: high] [network] ${expected}`);
      expect(JSON.parse(rows()[0]!.context).diagnosticData.data.text).toBe(expected);
    }
  );

  it('stores distinct reports separately without admitting any severity to automatic triage', async () => {
    for (const severity of ['low', 'medium', 'high', 'critical']) {
      await send({ ...report, severity, description: `Different report ${severity}` });
    }
    expect(new Set(rows().map((row) => row.id)).size).toBe(4);
    env.PLATFORM_FEEDBACK_PROJECT_ID = 'feedback-project';
    env.PLATFORM_FEEDBACK_TRIAGE_ERROR_LIMIT = '1';
    main
      .prepare('INSERT INTO projects (id, user_id) VALUES (?, ?)')
      .run('feedback-project', owner.userId);
    const diagnose = vi.fn(async () => {
      throw new Error('Per-run debugging token ceiling reached');
    });
    const excluded = await runPlatformFeedbackTriage(env, 'cron', { diagnose });
    expect(excluded.groupsFound).toBe(0);
    expect(main.prepare('SELECT * FROM platform_feedback_triages').all()).toHaveLength(0);
    expect(diagnose).not.toHaveBeenCalled();
    // Older ordinary errors must still reach admission despite reports exhausting the LIMIT.
    observability
      .prepare(
        `INSERT INTO platform_errors (id, source, level, message, timestamp)
      VALUES (?, 'api', 'error', 'Ordinary platform failure', ?)`
      )
      .run(crypto.randomUUID(), Date.now() - 10_000);
    const control = await runPlatformFeedbackTriage(env, 'cron', { diagnose });
    expect(control.groupsFound).toBe(1);
    expect(main.prepare('SELECT * FROM platform_feedback_triages').all()).toHaveLength(1);
    // Schema-derived main fixture omits defaults; row admission is the control here.
    // Model calls are outside this storage/selection slice.
  });

  it('does not let a client error forge report exclusion through its ID or context', async () => {
    env.PLATFORM_FEEDBACK_PROJECT_ID = 'feedback-project';
    main
      .prepare('INSERT INTO projects (id, user_id) VALUES (?, ?)')
      .run('feedback-project', owner.userId);
    observability
      .prepare(
        `INSERT INTO platform_errors (id, source, level, message, context, timestamp)
      VALUES (?, 'client', 'error', 'Client failure', ?, ?)`
      )
      .run(
        `${ENVIRONMENT_REPORT_ID_PREFIX}forged`,
        JSON.stringify({ reportType: 'environment-report' }),
        Date.now()
      );
    const result = await runPlatformFeedbackTriage(env, 'cron', {
      diagnose: async () => {
        throw new Error('Per-run debugging token ceiling reached');
      },
    });
    expect(result.groupsFound).toBe(1);
  });

  it('evicts reports before ordinary errors at the shared row cap', async () => {
    env.OBSERVABILITY_ERROR_MAX_ROWS = '2';
    observability
      .prepare(
        `INSERT INTO platform_errors (id, source, level, message, timestamp, created_at)
      VALUES ('ordinary', 'api', 'error', 'Older ordinary error', ?, ?)`
      )
      .run(Date.now() - 20_000, Date.now() - 20_000);
    for (let i = 0; i < 3; i++) await send();
    expect(rows()).toHaveLength(4);
    await purgeExpiredErrors(env.OBSERVABILITY_DATABASE, env);
    expect(rows()).toHaveLength(2);
    expect(rows().some((row) => row.id === 'ordinary')).toBe(true);
    expect(rows().filter((row) => row.id.startsWith(ENVIRONMENT_REPORT_ID_PREFIX))).toHaveLength(1);
  });
});
