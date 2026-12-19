import { drizzle } from 'drizzle-orm/d1';
import { type Hono } from 'hono';

import * as schema from '../../db/schema';
import type { Env } from '../../env';
import { getUserId } from '../../middleware/auth';
import { errors } from '../../middleware/error';
import {
  jsonValidator,
  RunDebugDiagnosisSchema,
  SaveDebugDiagnosisIdeaSchema,
} from '../../schemas';
import {
  createDebugDiagnosisRun,
  getDebugDiagnosisRun,
  listDebugDiagnoses,
  retryDebugDiagnosisRun,
  saveDebugDiagnosisAsIdea,
} from '../../services/debug-agent';
import { getDebugAgentTrace, listDebugAgentTraces } from '../../services/debug-agent-traces';
import {
  cancelDiagnosisRunner,
  listDiagnosisEvents,
  startDiagnosisRunner,
} from '../../services/diagnosis-runner';
export function registerAdminDiagnosisRoutes(adminObservabilityRoutes: Hono<{ Bindings: Env }>) {
  adminObservabilityRoutes.get('/debug/projects', async (c) => {
    const db = drizzle(c.env.DATABASE, { schema });
    const projects = await db
      .select({ id: schema.projects.id, name: schema.projects.name })
      .from(schema.projects)
      .orderBy(schema.projects.name)
      .limit(200);
    return c.json({ projects });
  });

  adminObservabilityRoutes.get('/diagnoses', async (c) => {
    const result = await listDebugDiagnoses(c.env, {
      summaryOnly: c.req.query('summaryOnly') === 'true',
      errorId: c.req.query('errorId'),
      startTime: c.req.query('startTime'),
      endTime: c.req.query('endTime'),
    });
    return c.json(result);
  });

  adminObservabilityRoutes.post('/diagnoses', jsonValidator(RunDebugDiagnosisSchema), async (c) => {
    const body = c.req.valid('json');
    if (
      (!body.errorId && (!body.startTime || !body.endTime)) ||
      (body.errorId && (body.startTime || body.endTime))
    ) {
      throw errors.badRequest('Provide either errorId or a startTime/endTime window');
    }
    try {
      const run = await createDebugDiagnosisRun(c.env, getUserId(c), body);
      await startDiagnosisRunner(c.env, run.id);
      return c.json({ run }, 202);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Diagnosis failed';
      if (message.includes('budget') || message.includes('token ceiling')) {
        return c.json({ error: 'DEBUG_BUDGET_EXHAUSTED', message }, 429);
      }
      if (message.includes('not found') || message.includes('window'))
        throw errors.badRequest(message);
      throw err;
    }
  });

  adminObservabilityRoutes.get('/diagnosis-runs/:runId', async (c) => {
    const run = await getDebugDiagnosisRun(c.env, c.req.param('runId'));
    if (!run) throw errors.notFound('Diagnosis run not found');
    const cursor = Number(c.req.query('cursor') ?? 0);
    const eventResult = await listDiagnosisEvents(
      c.env,
      run.id,
      Number.isFinite(cursor) && cursor >= 0 ? cursor : 0
    );
    return c.json({ run, ...eventResult });
  });

  adminObservabilityRoutes.get('/diagnosis-runs/:runId/events', async (c) => {
    const run = await getDebugDiagnosisRun(c.env, c.req.param('runId'));
    if (!run) throw errors.notFound('Diagnosis run not found');
    const cursor = Number(c.req.query('cursor') ?? 0);
    return c.json(
      await listDiagnosisEvents(c.env, run.id, Number.isFinite(cursor) && cursor >= 0 ? cursor : 0)
    );
  });

  adminObservabilityRoutes.post('/diagnosis-runs/:runId/cancel', async (c) => {
    const run = await getDebugDiagnosisRun(c.env, c.req.param('runId'));
    if (!run) throw errors.notFound('Diagnosis run not found');
    await cancelDiagnosisRunner(c.env, run.id);
    return c.json({ accepted: true }, 202);
  });

  adminObservabilityRoutes.post('/diagnosis-runs/:runId/retry', async (c) => {
    const run = await retryDebugDiagnosisRun(c.env, c.req.param('runId'), getUserId(c));
    await startDiagnosisRunner(c.env, run.id);
    return c.json({ run }, 202);
  });

  // Full redacted debugging-agent run traces (debug-agent-traces.ts). Read-only; the parent admin
  // router enforces requireSuperadmin(). Consumed by the planned replay harness, not the UI.
  adminObservabilityRoutes.get('/debug-agent-traces', async (c) => {
    const since = c.req.query('since');
    const until = c.req.query('until');
    for (const [name, value] of [
      ['since', since],
      ['until', until],
    ] as const) {
      if (value !== undefined && !Number.isFinite(Date.parse(value))) {
        throw errors.badRequest(`${name} must be an ISO timestamp`);
      }
    }
    const outcome = c.req.query('outcome');
    if (outcome !== undefined && !['succeeded', 'failed', 'cancelled'].includes(outcome)) {
      throw errors.badRequest('outcome must be succeeded, failed or cancelled');
    }
    const rawLimit = c.req.query('limit');
    const limit = rawLimit === undefined ? undefined : Number.parseInt(rawLimit, 10);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
      throw errors.badRequest('limit must be a positive integer');
    }
    return c.json(
      await listDebugAgentTraces(c.env, {
        since: since ? new Date(since).toISOString() : undefined,
        until: until ? new Date(until).toISOString() : undefined,
        outcome: outcome as 'succeeded' | 'failed' | 'cancelled' | undefined,
        runId: c.req.query('runId') || undefined,
        diagnosisId: c.req.query('diagnosisId') || undefined,
        limit,
      })
    );
  });

  adminObservabilityRoutes.get('/debug-agent-traces/:traceId', async (c) => {
    const result = await getDebugAgentTrace(c.env, c.req.param('traceId'));
    if (!result) throw errors.notFound('Debugging agent trace not found');
    return c.json(result);
  });

  adminObservabilityRoutes.post(
    '/diagnoses/:diagnosisId/idea',
    jsonValidator(SaveDebugDiagnosisIdeaSchema),
    async (c) => {
      const body = c.req.valid('json');
      if (!body.projectId?.trim()) throw errors.badRequest('projectId is required');
      const result = await saveDebugDiagnosisAsIdea(
        c.env,
        c.req.param('diagnosisId'),
        body.projectId,
        getUserId(c),
        body.title
      );
      return c.json(result, 201);
    }
  );
}
