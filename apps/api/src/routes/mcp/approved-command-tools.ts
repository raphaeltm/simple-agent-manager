import * as v from 'valibot';

import type { Env } from '../../env';
import { AppError, errors } from '../../middleware/error';
import { admitRun } from '../../services/approved-commands/admission';
import { cancelRun, dispatchRun, reconcileRun } from '../../services/approved-commands/execution';
import { verifiedCaller } from '../../services/approved-commands/identity';
import { assertCommandsEnabled, loadRun, runView } from '../../services/approved-commands/models';
import { proposeRevision } from '../../services/approved-commands/revisions';
import { commandsView } from '../../services/approved-commands/view';
import {
  INTERNAL_ERROR,
  INVALID_PARAMS,
  jsonRpcError,
  type JsonRpcResponse,
  jsonRpcSuccess,
  type McpTokenData,
} from './_helpers';

const runInput = v.strictObject({
  name: v.pipe(v.string(), v.minLength(1)),
  requestId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
});
const idInput = v.strictObject({ runId: v.pipe(v.string(), v.regex(/^[0-9A-HJKMNP-TV-Z]{26}$/)) });
const proposeInput = v.strictObject({ commands: v.unknown() });

/** The chat's commands without each run's output, which together could fill an agent's context. */
async function commandsForAgent(env: Env, caller: Awaited<ReturnType<typeof verifiedCaller>>) {
  const view = await commandsView(
    env,
    caller.projectId,
    caller.sessionId,
    caller.userId,
    caller.identity
  );
  const none = {
    output: undefined,
    redacted: undefined,
    patternRedacted: undefined,
    truncated: undefined,
  };
  return { ...view, runs: view.runs.map((run) => ({ ...run, ...none })) };
}

export async function handleApprovedCommand(
  requestId: string | number | null,
  params: Record<string, unknown>,
  token: McpTokenData,
  env: Env,
  method: 'list' | 'status' | 'propose' | 'run' | 'cancel'
): Promise<JsonRpcResponse> {
  try {
    if (method === 'propose' || method === 'run') await assertCommandsEnabled(env);
    const caller = await verifiedCaller(env, token);
    let result: unknown;
    if (method === 'list') {
      if (Object.keys(params).length) throw errors.badRequest('list accepts no overrides');
      result = await commandsForAgent(env, caller);
    } else if (method === 'propose') {
      const p = v.safeParse(proposeInput, params);
      if (!p.success) throw errors.badRequest('Supply only commands; identity is derived by SAM');
      await proposeRevision(env, caller, p.output.commands);
      result = await commandsForAgent(env, caller);
    } else if (method === 'run') {
      const p = v.safeParse(runInput, params);
      if (!p.success)
        throw errors.badRequest(
          'Supply only name and a unique requestId. Command overrides are not allowed'
        );
      const admitted = await admitRun(env, caller, p.output.name, p.output.requestId);
      if (admitted.created) await dispatchRun(env, admitted.run);
      result = runView(await loadRun(env, caller.projectId, caller.sessionId, admitted.run.id));
    } else {
      const p = v.safeParse(idInput, params);
      if (!p.success) throw errors.badRequest('Supply only the runId returned by run');
      const run = await loadRun(env, caller.projectId, caller.sessionId, p.output.runId);
      if (run.user_id !== caller.userId || run.identity !== caller.identity)
        throw errors.forbidden('This command belongs to another agent');
      result = runView(await (method === 'cancel' ? cancelRun(env, run) : reconcileRun(env, run)));
    }
    return jsonRpcSuccess(requestId, { content: [{ type: 'text', text: JSON.stringify(result) }] });
  } catch (error) {
    return jsonRpcError(
      requestId,
      error instanceof AppError ? INVALID_PARAMS : INTERNAL_ERROR,
      error instanceof AppError
        ? error.message
        : 'Approved commands unavailable; read status before retrying'
    );
  }
}
