import {
  type ApprovedCommandAuthorization,
  type ApprovedCommandJob,
  type ApprovedCommandLaunch,
  type ApprovedCommandResult,
  commandPrerequisites,
} from '@simple-agent-manager/shared';
import * as v from 'valibot';

import type { Env } from '../../env';
import { getCredentialEncryptionKey } from '../../lib/secrets';
import { ulid } from '../../lib/ulid';
import { errors } from '../../middleware/error';
import { proxyApprovedCommandOnVm } from '../../routes/mcp/workspace-tools';
import { decrypt } from '../encryption';
import { getAcpSession, getSession } from '../project-data';
import { RUN_AUTHORITY_SQL } from './identity';
import {
  chain,
  commandLimits,
  commands,
  commandsEnabled,
  latestRuns,
  loadRun,
  resultSchema,
  revision,
  type RunRow,
} from './models';
import { notifyCommand } from './notices';

export function runCaller(run: RunRow) {
  return {
    workspaceId: run.workspace_id,
    projectId: run.project_id,
    userId: run.user_id,
    agentSessionId: run.agent_session_id,
  };
}
export async function assertRunChat(env: Env, run: RunRow) {
  const [chat, acp] = await Promise.all([
    getSession(env, run.project_id, run.session_id),
    getAcpSession(env, run.project_id, run.agent_session_id),
  ]);
  if (
    !chat ||
    chat.workspaceId !== run.workspace_id ||
    chat.taskId !== run.task_id ||
    chat.createdByUserId !== run.user_id ||
    !acp ||
    acp.workspaceId !== run.workspace_id ||
    acp.chatSessionId !== run.session_id ||
    acp.status !== 'running'
  )
    throw errors.forbidden('Command chat or agent identity changed');
}
export async function dispatchRun(env: Env, run: RunRow) {
  const grant = await revision(env, run.project_id, run.session_id, run.revision_id);
  const def = grant && commands(grant).find((d) => d.name === run.name);
  if (!def) throw errors.conflict('Command definition is unavailable');
  // Before dispatch, repeat current authority. The VM also calls authorize after setup,
  // which fences a cancellation or replacement that wins during the network call.
  const live = await env.DATABASE.prepare(
    `SELECT id FROM approved_command_runs WHERE id = ? AND released = 0 AND cancel_requested = 0 AND ${RUN_AUTHORITY_SQL}`
  )
    .bind(run.id)
    .first();
  if (!live) {
    // Only the creator dispatches. Cancellation or supersession won before any VM I/O.
    return finishRun(env, run, {
      runId: run.id,
      status: 'interrupted',
      reason: 'denied',
      commitSha: null,
    });
  }
  const job: ApprovedCommandJob = {
    runId: run.id,
    agentSessionId: run.agent_session_id,
    projectId: run.project_id,
    taskId: run.task_id,
    userId: run.user_id,
    revisionId: run.revision_id,
    command: def,
    expectedSha: run.expected_sha,
  };
  try {
    const result = v.parse(
      resultSchema,
      await proxyApprovedCommandOnVm(env, runCaller(run), 'start', run.id, job)
    );
    if (result.runId !== run.id) throw errors.conflict('VM returned a different run');
    if (result.status !== 'running') await finishRun(env, run, result);
  } catch {
    // Unknown acceptance is never retried as a fresh start. Status reconciliation owns it.
    await env.DATABASE.prepare(
      `UPDATE approved_command_runs SET message = 'Checking outcome; read status before requesting another command' WHERE id = ? AND released = 0`
    )
      .bind(run.id)
      .run();
  }
}
export async function authorizeRun(
  env: Env,
  run: RunRow,
  input: ApprovedCommandAuthorization
): Promise<ApprovedCommandLaunch> {
  if (input.agentSessionId !== run.agent_session_id || input.revisionId !== run.revision_id)
    throw errors.forbidden('Command authorization scope mismatch');
  await assertRunChat(env, run);
  const c = await chain(env, run.project_id, run.session_id);
  const grant = await revision(env, run.project_id, run.session_id, run.revision_id);
  if (!grant || !c || c.active_revision_id !== grant.id || grant.status !== 'approved')
    throw errors.forbidden('Command approval is no longer active');
  const def = commands(grant).find((d) => d.name === run.name);
  const eligible = commandPrerequisites(
    commands(grant),
    run.name,
    run.revision_id,
    await latestRuns(env, run.project_id, run.session_id, run.revision_id)
  );
  if (
    !def ||
    !eligible.ok ||
    (eligible.commitSha && eligible.commitSha !== input.commitSha) ||
    (run.expected_sha && run.expected_sha !== input.commitSha) ||
    JSON.stringify(eligible.prerequisiteIds) !== run.prerequisite_ids
  )
    throw errors.conflict('Prerequisites or checkout changed; run fresh prerequisites');
  if (
    Date.now() >= Date.parse(run.started_at) + def.timeoutMs ||
    def.timeoutMs > (await commandLimits(env)).timeoutMs
  )
    throw errors.forbidden('Command execution deadline expired');
  let secret: string | undefined;
  if (def.secretName) {
    const key = await env.DATABASE.prepare(
      'SELECT ciphertext, iv FROM approved_command_secrets WHERE revision_id = ? AND name = ?'
    )
      .bind(grant.id, def.secretName)
      .first();
    const parsed = v.safeParse(v.object({ ciphertext: v.string(), iv: v.string() }), key);
    if (!parsed.success) throw errors.forbidden('Revision key is unavailable');
    secret = await decrypt(
      parsed.output.ciphertext,
      parsed.output.iv,
      getCredentialEncryptionKey(env)
    );
  }
  // Last awaited operation before returning plaintext. Includes generation/liveness,
  // owner, member, grant, agent, cancellation and evidence-version checks in ONE write.
  const result = await env.DATABASE.prepare(
    `UPDATE approved_command_runs SET authorized_at = ?, commit_sha = ?, message = 'Running command'
    WHERE id = ? AND status = 'running' AND released = 0 AND cancel_requested = 0 AND is_latest = 1
    AND (commit_sha IS NULL OR commit_sha = ?) AND started_at > ? AND ${RUN_AUTHORITY_SQL}
    AND EXISTS (SELECT 1 FROM approved_command_chains WHERE project_id = ? AND session_id = ? AND version = ?)`
  )
    .bind(
      new Date().toISOString(),
      input.commitSha,
      run.id,
      input.commitSha,
      new Date(Date.now() - def.timeoutMs).toISOString(),
      run.project_id,
      run.session_id,
      c.version
    )
    .run();
  if (result.meta.changes !== 1) throw errors.forbidden('Command authority changed before launch');
  return { allowed: true, ...(secret === undefined ? {} : { secret }) };
}
export async function finishRun(env: Env, prior: RunRow, result: ApprovedCommandResult) {
  if (result.runId !== prior.id || result.status === 'running')
    throw errors.badRequest('A terminal result for this run is required');
  const run = await loadRun(env, prior.project_id, prior.session_id, prior.id);
  if (run.released) return; // callback replay cannot overwrite the durable winner
  const grant = await revision(env, run.project_id, run.session_id, run.revision_id);
  const def = grant && commands(grant).find((d) => d.name === run.name);
  if (!grant || !def) throw errors.conflict('Command definition is unavailable');
  const c = await chain(env, run.project_id, run.session_id);
  const eligible = commandPrerequisites(
    commands(grant),
    run.name,
    run.revision_id,
    await latestRuns(env, run.project_id, run.session_id, run.revision_id)
  );
  const cleanPass =
    (await commandsEnabled(env)) &&
    result.status === 'passed' &&
    result.reason === 'completed' &&
    Boolean(result.commitSha) &&
    run.authorized_at !== null &&
    run.commit_sha === result.commitSha &&
    (!run.expected_sha || run.expected_sha === result.commitSha) &&
    eligible.ok &&
    JSON.stringify(eligible.prerequisiteIds) === run.prerequisite_ids;
  const status = run.cancel_requested
    ? run.cancel_status
    : cleanPass
      ? 'passed'
      : result.status === 'passed'
        ? 'failed'
        : result.status;
  const message =
    status === 'interrupted'
      ? 'Result unconfirmed. Check for side effects before retrying.'
      : run.cancel_requested
        ? run.cancel_status
        : result.reason === 'completed' && status !== 'passed'
          ? 'denied' // It exited zero, but SAM could not accept that as a pass.
          : result.reason;
  // The VM redacted this before it stored or sent it, with the same code as exec_with_secrets.
  // A cut inside a surrogate pair would leave half a character at the start.
  const output = result.output
    ? result.output.slice(-(await commandLimits(env)).output).replace(/^[\uDC00-\uDFFF]/, '')
    : null;
  const truncated = result.truncated || (output ?? '').length < (result.output ?? '').length;
  const db = env.DATABASE;
  const resultId = ulid();
  const writes = await db.batch([
    db
      .prepare(
        `UPDATE approved_command_runs SET status = ?, message = ?, output = ?, output_redacted = ?, output_pattern_redacted = ?, output_truncated = ?, commit_sha = ?, released = 1, finished_at = ?, result_id = ?
      WHERE id = ? AND released = 0 AND cancel_requested = ?
      ${status === 'passed' ? `AND ${RUN_AUTHORITY_SQL} AND is_latest = 1 AND EXISTS (SELECT 1 FROM approved_command_chains WHERE project_id = ? AND session_id = ? AND version = ?)` : ''}`
      )
      .bind(
        status,
        message,
        output,
        Number(result.redacted ?? false),
        Number(result.patternRedacted ?? false),
        Number(truncated),
        cleanPass && status === 'passed' ? result.commitSha : null,
        new Date().toISOString(),
        resultId,
        run.id,
        run.cancel_requested,
        ...(status === 'passed' ? [run.project_id, run.session_id, c?.version ?? -1] : [])
      ),
    db
      .prepare(
        `UPDATE approved_command_chains SET version = version + 1 WHERE project_id = ? AND session_id = ? AND EXISTS (SELECT 1 FROM approved_command_runs WHERE id = ? AND result_id = ?)`
      )
      .bind(run.project_id, run.session_id, run.id, resultId),
  ]);
  if (writes[0]?.meta.changes === 1) await notifyCommand(env, 'run', run.id);
  if (writes[0]?.meta.changes !== 1 && !run.cancel_requested) {
    // Grant/revocation/cancellation won while result reporting was suspended. Record no pass,
    // and keep the output: it shows what the command did.
    await finishRun(env, run, {
      ...result,
      status: 'interrupted',
      reason: 'denied',
      commitSha: null,
    });
  }
}
export async function cancelRun(env: Env, run: RunRow) {
  await env.DATABASE.prepare(
    `UPDATE approved_command_runs SET cancel_requested = 1, message = 'Cancellation requested; checking outcome' WHERE id = ? AND released = 0`
  )
    .bind(run.id)
    .run();
  return reconcileRun(env, await loadRun(env, run.project_id, run.session_id, run.id));
}
export async function reconcileRun(env: Env, run: RunRow) {
  if (run.released) return run;
  const current = await env.DATABASE.prepare(
    `SELECT w.callback_generation, w.status, n.status AS node_status FROM workspaces w LEFT JOIN nodes n ON n.id = w.node_id WHERE w.id = ?`
  )
    .bind(run.workspace_id)
    .first();
  const resource = v.safeParse(
    v.object({
      callback_generation: v.nullable(v.string()),
      status: v.string(),
      node_status: v.nullable(v.string()),
    }),
    current
  );
  if (
    current === null ||
    (resource.success &&
      (resource.output.callback_generation !== run.generation ||
        ['sleeping', 'stopped', 'deleted'].includes(resource.output.status)))
  ) {
    await finishRun(env, run, {
      runId: run.id,
      status: 'interrupted',
      reason: 'interrupted',
      commitSha: null,
    });
  } else {
    const authorized = await env.DATABASE.prepare(
      `SELECT id FROM approved_command_runs WHERE id = ? AND ${RUN_AUTHORITY_SQL}`
    )
      .bind(run.id)
      .first();
    if (!authorized && !run.cancel_requested) {
      await env.DATABASE.prepare(
        "UPDATE approved_command_runs SET cancel_requested = 1, message = 'Command authority ended; checking cancellation' WHERE id = ? AND released = 0 AND cancel_requested = 0"
      )
        .bind(run.id)
        .run();
      run = await loadRun(env, run.project_id, run.session_id, run.id);
    }
    const grant = await revision(env, run.project_id, run.session_id, run.revision_id);
    const def = grant && commands(grant).find((d) => d.name === run.name);
    if (def && Date.now() >= Date.parse(run.started_at) + def.timeoutMs && !run.cancel_requested) {
      await env.DATABASE.prepare(
        "UPDATE approved_command_runs SET cancel_requested = 1, cancel_status = 'timed_out', message = 'Deadline exceeded; checking cancellation' WHERE id = ? AND released = 0 AND cancel_requested = 0"
      )
        .bind(run.id)
        .run();
      run = await loadRun(env, run.project_id, run.session_id, run.id);
    }
    try {
      const parsed = v.safeParse(
        resultSchema,
        await proxyApprovedCommandOnVm(
          env,
          runCaller(run),
          run.cancel_requested ? 'cancel' : 'status',
          run.id
        )
      );
      if (parsed.success && parsed.output.runId === run.id) {
        if (parsed.output.status !== 'running') await finishRun(env, run, parsed.output);
        else
          await env.DATABASE.prepare(
            'UPDATE approved_command_runs SET reconcile_attempts = 0, next_check_at = ?, message = ? WHERE id = ? AND released = 0'
          )
            .bind(
              Date.now() + (await commandLimits(env)).reconcileIntervalMs,
              run.cancel_requested ? 'Cancellation requested; checking outcome' : 'Running command',
              run.id
            )
            .run();
      }
    } catch {
      /* Uncertainty retains the chain slot; never starts the command again. */
    }
  }
  return loadRun(env, run.project_id, run.session_id, run.id);
}
