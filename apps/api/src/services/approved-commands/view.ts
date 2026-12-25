import { type ApprovedCommandsView, commandPrerequisites } from '@simple-agent-manager/shared';
import * as v from 'valibot';

import type { Env } from '../../env';
import { errors } from '../../middleware/error';
import { getSession } from '../project-data';
import { commandVersionIssue, grantAuthorityCurrent, membership } from './identity';
import {
  chain,
  commandLimits,
  commands,
  commandsEnabled,
  latestRuns,
  revision,
  revisionView,
  safeHistory,
} from './models';

export async function commandsView(
  env: Env,
  project: string,
  session: string,
  user: string,
  expectedIdentity?: string
): Promise<ApprovedCommandsView> {
  const member = await membership(env, project, user);
  const chat = await getSession(env, project, session);
  if (!chat) throw errors.notFound('Chat session');
  const c = await chain(env, project, session);
  const limits = await commandLimits(env);
  const [active, pending, history] = await Promise.all([
    revision(env, project, session, c?.active_revision_id ?? null),
    revision(env, project, session, c?.pending_revision_id ?? null),
    env.DATABASE.prepare(
      'SELECT * FROM approved_command_runs WHERE project_id = ? AND session_id = ? ORDER BY started_at DESC, id DESC LIMIT ?'
    )
      .bind(project, session, limits.history + 1)
      .all(),
  ]);
  const latest = active ? await latestRuns(env, project, session, active.id) : [];
  let unavailableReason: string | null = (await commandsEnabled(env))
    ? null
    : 'Approved commands are not enabled on this installation';
  if (!unavailableReason && chat.workspaceId) {
    const raw = await env.DATABASE.prepare(
      'SELECT n.runtime, n.agent_version, w.status, w.callback_generation FROM workspaces w LEFT JOIN nodes n ON n.id = w.node_id WHERE w.id = ? AND w.project_id = ?'
    )
      .bind(chat.workspaceId, project)
      .first();
    const runtime = v.safeParse(
      v.object({
        runtime: v.nullable(v.string()),
        agent_version: v.nullable(v.string()),
        status: v.string(),
        callback_generation: v.nullable(v.string()),
      }),
      raw
    );
    // Sleeping chats can still receive owner decisions; wake alone preserves evidence.
    if (runtime.success && ['running', 'recovery'].includes(runtime.output.status)) {
      if (runtime.output.runtime !== 'vm')
        unavailableReason = 'Approved commands require a VM workspace';
      else if (!runtime.output.callback_generation)
        unavailableReason = 'Restart this workspace to establish a command generation';
      else unavailableReason = commandVersionIssue(env, runtime.output.agent_version);
    }
  }
  const authorityChanged = active && !(await grantAuthorityCurrent(env, active.id));
  if (authorityChanged)
    unavailableReason =
      'These commands need a new approval; ask the owner to review a new revision';
  const differentAgent =
    active && expectedIdentity !== undefined && active.identity !== expectedIdentity;
  if (differentAgent) unavailableReason = 'This agent needs a new owner-approved command revision';
  return {
    active: active?.status === 'approved' ? revisionView(active) : null,
    pending: pending?.status === 'pending' ? revisionView(pending) : null,
    canDecide: member.owner === user && member.role === 'owner',
    unavailableReason,
    eligibility: active
      ? Object.fromEntries(
          commands(active).map((def) => [
            def.name,
            differentAgent || authorityChanged
              ? { ok: false as const, blockedBy: def.name }
              : commandPrerequisites(commands(active), def.name, active.id, latest),
          ])
        )
      : {},
    runs: safeHistory(history.results.slice(0, limits.history)),
    hasMoreRuns: history.results.length > limits.history,
  };
}
