import * as v from 'valibot';

import type { Env } from '../../env';
import { log } from '../../lib/logger';
import { reconcileRun } from './execution';
import { commandLimits, runSchema } from './models';
import { notifyCommand } from './notices';
/**
 * Five-minute cron: at default 5/tick, 60 attempts/hour. Each selected unresolved job
 * is deferred before network I/O; no dead VM monopolizes the page. At 1,000 unresolved
 * jobs a full round takes <= 16h40m; callbacks remain the prompt completion path.
 * Network work is outside the synchronous cron critical path and every call is bounded.
 * Unknown outcomes retain the reservation. Only verified VM terminal or ended generation
 * releases it. After 3 inconclusive probes it is quarantined until manual status or
 * a callback, so age/transport failures can never authorize overlapping side effects.
 */
export async function scheduleCommandMaintenance(
  env: Env,
  waitUntil: (p: Promise<unknown>) => void
) {
  // Keep reconciling existing jobs even when the operator disables new starts.
  const {
    reconcileBatch: limit,
    reconcileIntervalMs: interval,
    reconcileMaxAttempts: attempts,
    reconcileTimeoutMs,
    noticeRetryMs,
  } = await commandLimits(env);
  const now = Date.now();
  const { results } = await env.DATABASE.prepare(
    'SELECT * FROM approved_command_runs WHERE released = 0 AND next_check_at <= ? ORDER BY next_check_at, id LIMIT ?'
  )
    .bind(now, limit)
    .all();
  for (const raw of results) {
    const p = v.safeParse(runSchema, raw);
    if (!p.success) {
      const id = v.safeParse(v.object({ id: v.string() }), raw);
      if (id.success)
        await env.DATABASE.prepare(
          'UPDATE approved_command_runs SET next_check_at = NULL WHERE id = ?'
        )
          .bind(id.output.id)
          .run();
      log.warn('approved_commands.reconcile_invalid_row', { id: id.success ? id.output.id : null });
      continue;
    }
    const run = p.output;
    const claimed = await env.DATABASE.prepare(
      `UPDATE approved_command_runs SET reconcile_attempts = reconcile_attempts + 1,
      next_check_at = CASE WHEN reconcile_attempts + 1 >= ? THEN NULL ELSE ? END,
      message = CASE WHEN reconcile_attempts + 1 >= ? THEN 'Outcome unknown. Read status or restart the workspace to recover; no command was restarted' ELSE message END
      WHERE id = ? AND released = 0 AND next_check_at IS ?`
    )
      .bind(attempts, now + interval, attempts, run.id, run.next_check_at)
      .run();
    if (claimed.meta.changes !== 1) continue;
    waitUntil(
      reconcileRun(
        {
          ...env,
          WORKSPACE_TOOL_TIMEOUT_MS: String(reconcileTimeoutMs),
        },
        run
      ).catch(() => {
        log.warn('approved_commands.reconcile_failed', { runId: run.id });
      })
    );
  }
  // Notices have a bounded retry window: after the original durable-delivery TTL,
  // leave the result in chat history without waking it late.
  for (const kind of ['revision', 'run'] as const) {
    const table = kind === 'revision' ? 'approved_command_revisions' : 'approved_command_runs';
    const time = kind === 'revision' ? 'decided_at' : 'finished_at';
    const terminal =
      kind === 'revision' ? "status IN ('approved','declined','revoked')" : 'released = 1';
    // Rotate claimed rows behind waiting peers before delivery. An unreachable chat
    // cannot occupy every batch. Keep the expiry tied to the original event.
    const { results: notices } = await env.DATABASE.prepare(
      `UPDATE ${table} SET notice_after = ? WHERE id IN (
        SELECT id FROM ${table} WHERE notified_at IS NULL AND ${terminal}
        AND COALESCE(notice_after, ${time}) BETWEEN ? AND ? AND ${time} >= ?
        ORDER BY COALESCE(notice_after, ${time}), id LIMIT ?
      ) RETURNING id`
    )
      .bind(
        new Date(now + interval).toISOString(),
        new Date(now - noticeRetryMs).toISOString(),
        new Date(now).toISOString(),
        new Date(now - noticeRetryMs).toISOString(),
        limit
      )
      .all();
    for (const row of notices) {
      const p = v.safeParse(v.object({ id: v.string() }), row);
      if (p.success) waitUntil(notifyCommand(env, kind, p.output.id));
    }
  }
}
